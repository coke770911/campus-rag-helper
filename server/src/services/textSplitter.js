const { RecursiveCharacterTextSplitter } = require('@langchain/textsplitters');

const CHUNK_SIZE = 800;

// 優先在段落、法規條文（行首「第」）、句末標點切開，最後才退到逗號與空白
const SEPARATORS = ['\n\n', '\n第', '\n', '。', '！', '？', '；', '，', ' ', ''];

async function splitText(text, metadata = {}) {
  const splitter = new RecursiveCharacterTextSplitter({
    chunkSize: CHUNK_SIZE,
    chunkOverlap: 150,
    separators: SEPARATORS,
  });

  const chunks = await splitter.createDocuments([text], [metadata]);

  return chunks.map((chunk, index) => ({
    text: chunk.pageContent,
    metadata: {
      ...chunk.metadata,
      chunkIndex: index,
    },
  }));
}

// rawText 為字串（一般文件）或條目陣列；條目可為字串或 { text, audience, departments }
async function buildChunks(rawText, documentId, filename) {
  if (Array.isArray(rawText)) {
    const chunks = [];
    for (const raw of rawText) {
      const entry = typeof raw === 'string' ? raw : raw?.text;
      if (!entry || !entry.trim()) continue;
      // 條目自帶的適用對象／系所存進段落 metadata，優先於文件標籤
      const tags = {};
      if (raw.audience) tags.audience = raw.audience;
      if (raw.departments) tags.departments = raw.departments;
      if (entry.length > CHUNK_SIZE) {
        const sub = await splitText(entry, { documentId, filename, ...tags });
        chunks.push(...sub);
      } else {
        chunks.push({
          text: entry,
          metadata: { documentId, filename, ...tags },
        });
      }
    }
    chunks.forEach((c, i) => {
      c.metadata.chunkIndex = i;
    });
    return chunks;
  }
  return splitText(rawText, { documentId, filename });
}

module.exports = { splitText, buildChunks };
