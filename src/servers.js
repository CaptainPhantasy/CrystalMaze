import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';

const PROTOCOL_VERSION = '2024-11-05';

// Where the shape-matching server lives. No default is baked in, so no
// machine's layout ships in the source. Set CRYSTALMAZE_MCP_SERVER to use it.
const DEFAULT_SERVER = '';

export function serverEntry() {
  return process.env.CRYSTALMAZE_MCP_SERVER || DEFAULT_SERVER;
}

function connect(child) {
  let buffer = '';
  const pending = new Map();

  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buffer += chunk;
    let index = buffer.indexOf('\n');

    while (index !== -1) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);

      if (line) {
        let message;
        try {
          message = JSON.parse(line);
        } catch {
          message = null;
        }

        if (message && message.id != null && pending.has(message.id)) {
          const settle = pending.get(message.id);
          pending.delete(message.id);
          if (message.error) {
            settle.reject(new Error(message.error.message || 'server returned an error'));
          } else {
            settle.resolve(message.result);
          }
        }
      }

      index = buffer.indexOf('\n');
    }
  });

  let failure;
  function fail(error) {
    failure = error;
    for (const settle of pending.values()) settle.reject(error);
    pending.clear();
  }
  child.on('error', fail);
  child.stdin.on('error', fail);
  child.once('exit', () => fail(new Error('Shape server exited')));

  return {
    request(id, method, params) {
      return new Promise((resolve, reject) => {
        if (failure) return reject(failure);
        pending.set(id, { resolve, reject });
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      });
    },
    notify(method, params) {
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
    },
  };
}

function readText(result) {
  const part = Array.isArray(result?.content)
    ? result.content.find((entry) => entry.type === 'text')
    : null;
  return part ? part.text : null;
}

export async function fetchServerAnalogies(problem, options = {}) {
  const entry = serverEntry();
  if (!existsSync(entry)) return null;

  const child = spawn(process.execPath, [entry], { stdio: ['pipe', 'pipe', 'ignore'] });
  const link = connect(child);
  const timeout = setTimeout(() => child.kill('SIGKILL'), options.timeoutMs || 10000);

  try {
    await link.request(1, 'initialize', {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'crystalmaze', version: '0.1.0' },
    });
    link.notify('notifications/initialized');

    const result = await link.request(2, 'tools/call', {
      name: 'analogy_synthesizer',
      arguments: {
        problem_description: problem,
        abstraction_level: options.abstractionLevel || 'deep',
        max_results: options.maxResults || 4,
      },
    });

    const text = readText(result);
    return text ? JSON.parse(text) : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timeout);
    if (child.exitCode === null && child.signalCode === null) {
      const force = setTimeout(() => child.kill('SIGKILL'), 500);
      child.once('exit', () => clearTimeout(force));
      child.kill();
    }
  }
}

export function applyServerResult(result, server, domains = []) {
  if (!server || !Array.isArray(server.analogies) || server.analogies.length === 0) {
    return result;
  }

  const wanted = new Set(domains.map(domain => domain.toLowerCase()));
  const matches = server.analogies.filter(a => typeof a?.source_domain === 'string' &&
    typeof a.structural_match === 'string' && (!wanted.size || wanted.has(a.source_domain.toLowerCase())));
  if (!matches.length) return result;
  result.analogies = matches.map((analogy) => ({
    domain: analogy.source_domain,
    sourcePattern: analogy.structural_match,
    mapping: Object.fromEntries(
      (analogy.mapping || []).map((pair) => [pair.source_feature, pair.target_feature]),
    ),
    architectureMove: (analogy.transferable_insights || [])[0] || 'No transferable insight returned.',
    confidence: analogy.confidence,
  }));

  const best = matches.some(a => a.source_domain === server.best_analogy?.domain)
    ? server.best_analogy : null;
  result.serverBacked = true;
  result.serverEvidence = {
    keyTerms: server.extracted_structure?.key_terms || [],
    relationshipTypes: server.extracted_structure?.relationship_types || [],
    abstractionLevel: server.abstraction_level,
  };

  const primary = result.analogies.find(a => a.domain === best?.domain) || result.analogies[0];
  result.architecture = {
    name: `${primary.domain} transfer`,
    summary: best?.suggested_approach || best?.rationale || primary.architectureMove,
    borrowedPatterns: result.analogies.map(a => a.sourcePattern),
    components: Object.values(primary.mapping),
    dataFlow: result.analogies.map(a => a.architectureMove),
  };
  const confidence = best?.confidence ?? primary.confidence;
  result.consensusReport = {
    confidence: Number.isFinite(confidence) ? confidence : null,
    confidenceSource: Number.isFinite(confidence) ? 'analogy_synthesizer' : 'not reported',
    strengths: result.analogies.map(a => a.sourcePattern),
    weaknesses: ['Live suggestions have not been independently validated.'],
    recommendations: [primary.architectureMove],
  };
  return result;
}
