import dotenv from 'dotenv';
dotenv.config();

import axios from 'axios';
import * as cheerio from 'cheerio';
import OpenAI from "openai";
import { ChromaClient } from "chromadb";

const openai = new OpenAI();
const chromaClient = new ChromaClient({ host: "localhost", port: 8000, ssl: false });
await chromaClient.heartbeat();

// Provide custom embedding function to avoid @chroma-core/default-embed dependency
const embeddingFunction = {
    embedDocuments: async (documents) => {
        const embeddings = [];
        for (const doc of documents) {
            const vec = await generateVectorEmbeddings({ text: doc });
            embeddings.push(vec);
        }
        return embeddings;
    },
    embedQuery: async (query) => {
        return await generateVectorEmbeddings({ text: query });
    }
};

const WEB_COLLECTION = `WEB-SCAPED-DATA-COLLECTION-1`;


async function ScrapeWebpage(url = ''){
    try {
        const {data} = await axios.get(url);    
    const $ = cheerio.load(data);

    const pageHead = $('head').html();
    const pageBody = $('body').html();

    const internalLinks = new Set();
    const externalLinks = new Set();

    $('a').each((_, el)=>{
        const link = $(el).attr('href');
    if (link) {
        if (link === '/') return;
        if (link.startsWith('http://') || link.startsWith('https://')) {
            externalLinks.add(link);
        } else {
            internalLinks.add(link);
        }
    }
    });

    return {
        head: pageHead, 
        body: pageBody, 
        internalLinks: Array.from(internalLinks), 
        externalLinks: Array.from(externalLinks)
    };
        
    } catch (error) {
        console.log(`Error in ${url}`)
    }
}

async function generateVectorEmbeddings({text}){
    const embedding = await openai.embeddings.create({
        model: "text-embedding-3-small",
        input:text,
        encoding_format: "float",
      });

      return embedding.data[0].embedding;
}

async function insertIntoDb({ embedding, url, body = '', head = '' }){
    const collection = await chromaClient.getOrCreateCollection({
        name: WEB_COLLECTION,
      });
      await collection.add({
        ids: [url],
        embeddings: [embedding],
        metadatas: [{ url, body, head }],
    });
}
/**
 * Chunks a given text into chunks of approximately the given number of tokens.
 * @param {string} text - The text to chunk.
 * @param {number} size - The approximate number of tokens per chunk.
 * @returns {string[]} Array of text chunks.
 */
function chunkText(text, size) {
    // Split text into words
    const words = text.split(/\s+/);
    const chunks = [];
    let currentChunk = [];
    let currentTokens = 0;

    for (let word of words) {
        // Estimate token count per word (roughly 1.3x word length/4 for English words; it's an approximation)
        const wordTokenEstimate = Math.max(1, Math.round(word.length / 4));
        if (currentTokens + wordTokenEstimate > size && currentChunk.length > 0) {
            chunks.push(currentChunk.join(' '));
            currentChunk = [word];
            currentTokens = wordTokenEstimate;
        } else {
            currentChunk.push(word);
            currentTokens += wordTokenEstimate;
        }
    }
    if (currentChunk.length > 0) {
        chunks.push(currentChunk.join(' '));
    }
    return chunks;
}

async function chat(question=''){
    const questionEmbeddings = await generateVectorEmbeddings({ text: question });
    const collection = await chromaClient.getOrCreateCollection({
        name: WEB_COLLECTION,
        embeddingFunction,
    });

    const collectionResult = await collection.query({
        nResults: 3,
        queryEmbeddings: [questionEmbeddings],
    });
    const body = collectionResult.metadatas[0]
        .map((e) => e.body)
        .filter((e) => !!e && e.trim() !== '');

    const url = collectionResult.metadatas[0]
        .map((e) => e.url)
        .filter((e) => !!e && e.trim() !== '');

    const response = await openai.chat.completions.create({
        model: 'gpt-5-nano',
        messages:[
            {
                role:'system',
                content:'You are a polite AI support agent expert in providing support to users on behalf of a webpage. Given the context about page content, reply the user accordingly'
            },
            {
                role:'user',
                content:`
                Query : ${question}\n\n
                URL: ${url}
                Retrived Context: ${body.join(', ')}
                `,
            }
        ],
    });
    console.log({
        message: `🤖: ${response.choices[0].message.content}`,
        url:url[0],
    });
}
async function ingest(url = ''){
    console.log(` <<<< start ingesting ${url}`);
    const { head, body, internalLinks } = await ScrapeWebpage(url);
    if (!head && !body) {
        console.log(`No content fetched for ${url}`);
        return;
    }
    const headEmbeddings = head ? await generateVectorEmbeddings({ text: head }) : null;
    if (headEmbeddings) {
        await insertIntoDb({ embedding: headEmbeddings, url, head });
    }
    const bodyChunks = body ? chunkText(body, 2000) : [];
    for (const chunk of bodyChunks) {
        const bodyEmbeddings = await generateVectorEmbeddings({ text: chunk });
        await insertIntoDb({ embedding: bodyEmbeddings, url, body: chunk, head: '' });
    }

    for (const link of internalLinks || []) {
        const _url = `${url}${link}`;
        await ingest(_url);
    }
    console.log(` >>>> ingested successfully ${url}`);
}

chat("what are latest blogs");


ScrapeWebpage("https://cheerio.js.org/docs/intro").then(console.log)