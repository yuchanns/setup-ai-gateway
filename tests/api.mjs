import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const base = process.env.AI_GATEWAY_BASE_URL;
const key = process.env.AI_API_KEY;
const model = process.argv[2];
const prompt = 'Greet the reader in one sentence.';
const bearer = { Authorization: `Bearer ${key}` };
const apis = [
  {
    name: 'chat-completions', path: '/v1/chat/completions', headers: bearer,
    body: { model, max_tokens: 64, messages: [{ role: 'user', content: prompt }] },
    text: data => data.choices?.[0]?.message?.content || '',
    delta: data => data.choices?.[0]?.delta?.content || '',
  },
  {
    name: 'responses', path: '/v1/responses', headers: bearer,
    body: { model, max_output_tokens: 64, input: prompt },
    text: data => data.output.flatMap(item => item.content || []).map(item => item.text || '').join(''),
    delta: data => data.type === 'response.output_text.delta' ? data.delta : '',
  },
  {
    name: 'messages', path: '/v1/messages',
    headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01' },
    body: { model, max_tokens: 64, messages: [{ role: 'user', content: prompt }] },
    text: data => data.content.map(item => item.text || '').join(''),
    delta: data => data.type === 'content_block_delta' ? data.delta?.text || '' : '',
  },
  {
    name: 'gemini', path: `/v1beta/models/${model}:generateContent`,
    streamPath: `/v1beta/models/${model}:streamGenerateContent?alt=sse`,
    headers: { 'x-goog-api-key': key },
    body: { contents: [{ role: 'user', parts: [{ text: prompt }] }], generationConfig: { maxOutputTokens: 64 } },
    text: data => data.candidates?.[0]?.content?.parts?.map(part => part.text || '').join('') || '',
    delta: data => data.candidates?.[0]?.content?.parts?.map(part => part.text || '').join('') || '',
  },
];
const artifacts = join(dirname(fileURLToPath(import.meta.url)), '..', '.artifacts');
mkdirSync(artifacts, { recursive: true });
const results = [];
for (const api of apis) {
  for (const stream of [false, true]) {
    const path = stream && api.streamPath ? api.streamPath : api.path;
    const body = api.streamPath ? api.body : { ...api.body, stream };
    const started = performance.now();
    const response = await fetch(`${base}${path}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...api.headers }, body: JSON.stringify(body),
    });
    const raw = await response.text();
    assert(response.ok, `${api.name}: HTTP ${response.status}: ${raw}`);
    let text;
    if (stream) {
      assert(response.headers.get('content-type')?.includes('text/event-stream'), `${api.name}: expected SSE`);
      const events = raw.split('\n').filter(line => line.startsWith('data:'))
        .map(line => line.slice(5).trim()).filter(data => data && data !== '[DONE]').map(data => JSON.parse(data));
      text = events.map(api.delta).join('');
    } else {
      text = api.text(JSON.parse(raw));
    }
    assert(text.trim(), `${api.name}: expected model output`);
    const transport = stream ? 'sse' : 'json';
    results.push({ api: api.name, transport, duration_seconds: (performance.now() - started) / 1000, text_length: text.length });
    writeFileSync(join(artifacts, 'api-results.json'), JSON.stringify(results, null, 2));
    console.log(`${api.name} (${transport}): received model output`);
  }
}

const toolPrompt = 'What is the weather in Tokyo? Call the get_weather tool.';
const toolParams = {
  type: 'object',
  properties: { city: { type: 'string' } },
  required: ['city'],
};
const toolChecks = [
  {
    name: 'chat-completions-tool',
    path: '/v1/chat/completions',
    headers: bearer,
    body: {
      model,
      max_tokens: 128,
      messages: [{ role: 'user', content: toolPrompt }],
      tools: [{
        type: 'function',
        function: {
          name: 'get_weather',
          description: 'Get current weather for a city.',
          parameters: toolParams,
        },
      }],
      tool_choice: 'auto',
    },
    extract: data => {
      const call = data.choices?.[0]?.message?.tool_calls?.find(tc => tc.function?.name === 'get_weather');
      assert(call, `chat-completions-tool: missing get_weather tool call: ${JSON.stringify(data)}`);
      return String(call.function.arguments || '');
    },
  },
  {
    name: 'responses-tool',
    path: '/v1/responses',
    headers: bearer,
    body: {
      model,
      max_output_tokens: 128,
      input: toolPrompt,
      tools: [{
        type: 'function',
        name: 'get_weather',
        description: 'Get current weather for a city.',
        parameters: toolParams,
      }],
      tool_choice: 'auto',
    },
    extract: data => {
      const call = (data.output || []).find(item => item.type === 'function_call' && item.name === 'get_weather');
      assert(call, `responses-tool: missing get_weather function_call: ${JSON.stringify(data)}`);
      return String(call.arguments || '');
    },
  },
  {
    name: 'messages-tool',
    path: '/v1/messages',
    headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01' },
    body: {
      model,
      max_tokens: 128,
      messages: [{ role: 'user', content: toolPrompt }],
      tools: [{
        name: 'get_weather',
        description: 'Get current weather for a city.',
        input_schema: toolParams,
      }],
    },
    extract: data => {
      const call = (data.content || []).find(item => item.type === 'tool_use' && item.name === 'get_weather');
      assert(call, `messages-tool: missing get_weather tool_use: ${JSON.stringify(data)}`);
      return JSON.stringify(call.input || {});
    },
  },
];

for (const check of toolChecks) {
  const started = performance.now();
  const response = await fetch(`${base}${check.path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...check.headers },
    body: JSON.stringify(check.body),
  });
  const raw = await response.text();
  assert(response.ok, `${check.name}: HTTP ${response.status}: ${raw}`);
  const payload = check.extract(JSON.parse(raw));
  assert(payload.includes('Tokyo'), `${check.name}: expected Tokyo in tool args, got ${payload}`);
  results.push({
    api: check.name,
    transport: 'json',
    duration_seconds: (performance.now() - started) / 1000,
    text_length: payload.length,
  });
  writeFileSync(join(artifacts, 'api-results.json'), JSON.stringify(results, null, 2));
  console.log(`${check.name} (json): received get_weather tool call`);
}
