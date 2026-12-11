/**
 * Custom OpenAI-compatible classifier endpoint for Expressions Plus.
 *
 * Sends the conversation snippet + sprite option list to any OpenAI-compatible
 * /chat/completions endpoint (URL + API key). Fully decoupled from the main
 * generation API, so classification never blocks or interferes with chat
 * generation and can run on a cheap/fast model.
 *
 * Connection strategy (modeled on Summaryception's connection utility, which
 * is known-good against these providers):
 *   - Local endpoints (localhost / LAN) go through SillyTavern's CORS proxy
 *     first, falling back to a direct call.
 *   - Cloud endpoints go direct first, falling back to the proxy.
 *   - Ticking "Use CORS proxy" forces the proxy to be tried first either way.
 *   - Proxied requests MUST carry ST's CSRF token (getRequestHeaders()), or
 *     the ST server rejects them. This was the missing piece in earlier versions.
 *   - Streaming (SSE) is used by default: it avoids the low non-streaming token
 *     ceiling some providers impose and lets reasoning models finish, which is
 *     what caused empty replies before. A non-streaming retry (with the
 *     thinking-disable switch) runs if streaming yields nothing.
 */

/**
 * ST's request headers, including the CSRF token. Required for any request
 * that goes through SillyTavern's own server (i.e. the /proxy/ endpoint).
 * @returns {object}
 */
function getStHeaders() {
    try {
        const ctx = globalThis.SillyTavern?.getContext?.();
        if (ctx && typeof ctx.getRequestHeaders === 'function') {
            return ctx.getRequestHeaders();
        }
    } catch {
        /* fall through */
    }
    return { 'Content-Type': 'application/json' };
}

/** Wraps a URL through SillyTavern's CORS proxy. */
function proxiedUrl(url) {
    return `/proxy/${url}`;
}

/**
 * Normalizes the configured URL into a real chat-completions endpoint.
 *   - already /chat/completions           → unchanged
 *   - ends in a version segment (/v1, /v4) → + /chat/completions
 *   - bare host                            → + /v1/chat/completions
 * Any query string (e.g. Azure's ?api-version=) is preserved.
 * @param {string} url
 * @returns {string}
 */
export function buildChatCompletionsUrl(url) {
    const raw = String(url || '').trim().replace(/\/+$/, '');
    if (!raw) return '';

    const [base, query] = raw.split('?');
    const suffix = query ? `?${query}` : '';

    if (/\/(chat\/)?completions$/i.test(base)) return raw;
    if (/\/v\d+$/i.test(base)) return `${base}/chat/completions${suffix}`;
    return `${base}/v1/chat/completions${suffix}`;
}

/** True for localhost / LAN addresses, which usually need the CORS proxy. */
function isLocalEndpoint(url) {
    return /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\]|192\.168\.\d+\.\d+|10\.\d+\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+)(:\d+)?/i.test(url);
}

/**
 * Performs the POST, trying the proxy and a direct call in the order that
 * best fits the endpoint. Returns the first response that actually comes
 * back (any HTTP status); throws only when every route fails to connect.
 *
 * @param {string} endpoint - resolved absolute endpoint URL
 * @param {object} authHeaders - Content-Type / Authorization for the provider
 * @param {string} body - JSON request body
 * @param {boolean} forceProxy - user ticked "Use CORS proxy"
 * @returns {Promise<Response>}
 */
async function postWithFallback(endpoint, authHeaders, body, forceProxy) {
    const viaProxy = async () => {
        console.info('[expressions-plus] Classifier POST → (proxy)', endpoint);
        return await fetch(proxiedUrl(endpoint), {
            method: 'POST',
            // ST's CSRF token first, then the provider's auth headers.
            headers: { ...getStHeaders(), ...authHeaders },
            body,
        });
    };
    const direct = async () => {
        console.info('[expressions-plus] Classifier POST → (direct)', endpoint);
        return await fetch(endpoint, { method: 'POST', headers: authHeaders, body });
    };

    const proxyFirst = forceProxy || isLocalEndpoint(endpoint);
    const [first, second] = proxyFirst ? [viaProxy, direct] : [direct, viaProxy];
    const firstName = proxyFirst ? 'CORS proxy' : 'direct call';
    const secondName = proxyFirst ? 'direct call' : 'CORS proxy';

    try {
        return await first();
    } catch (firstError) {
        console.warn(`[expressions-plus] ${firstName} failed (${firstError.message}); trying ${secondName}.`);
        try {
            return await second();
        } catch (secondError) {
            throw new Error(
                `Could not reach ${endpoint}. ${firstName}: ${firstError.message}. ${secondName}: ${secondError.message}. ` +
                'Set "enableCorsProxy: true" in config.yaml and restart SillyTavern, or check that the host is reachable and not blocked by an ad blocker.',
            );
        }
    }
}

/** Turns a non-OK response into a useful Error. */
async function throwForResponse(response, endpoint) {
    const errorText = await response.text().catch(() => '');
    if (response.status === 401) {
        throw new Error('Classifier returned 401 Unauthorized. Check the API key.');
    }
    if (response.status === 403) {
        throw new Error(`Classifier returned 403 Forbidden: ${errorText.slice(0, 160)}`);
    }
    if (response.status === 404) {
        throw new Error(`Classifier returned 404 for ${endpoint} — the provider doesn't serve that path. Check the URL in settings. Provider said: ${errorText.slice(0, 160)}`);
    }
    throw new Error(`Classifier request failed (${response.status}) at ${endpoint}: ${errorText.slice(0, 160)}`);
}

/**
 * Reads an SSE stream and assembles the reply. Reasoning deltas are collected
 * separately so a reasoning model that emits only thinking still yields text
 * for label matching.
 * @param {Response} response
 * @returns {Promise<string>}
 */
async function readStream(response) {
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let content = '';
    let reasoning = '';
    let buffer = '';

    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;

            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split('\n');
            buffer = lines.pop() || '';

            for (const line of lines) {
                const trimmed = line.trim();
                if (!trimmed || !trimmed.startsWith('data:')) continue;
                const data = trimmed.slice(5).trim();
                if (data === '[DONE]') continue;
                try {
                    const delta = JSON.parse(data).choices?.[0]?.delta;
                    if (delta?.content) content += delta.content;
                    if (delta?.reasoning_content) reasoning += delta.reasoning_content;
                } catch {
                    // keep-alives, comments, partial chunks
                }
            }
        }
    } finally {
        reader.releaseLock();
    }

    return content.trim() ? content : reasoning;
}

/**
 * Sends a classification request to a custom OpenAI-compatible endpoint.
 *
 * @param {object} config
 * @param {string} config.url - Endpoint URL (full path or base; completed automatically)
 * @param {string} config.key - API key (sent as Bearer). May be empty for local servers.
 * @param {string} config.model - Model name
 * @param {boolean} [config.useProxy=false] - Try SillyTavern's CORS proxy first
 * @param {string} systemPrompt - The selection instruction (already has {{labels}} substituted)
 * @param {string} userPrompt - The conversation snippet to classify
 * @returns {Promise<string>} The raw text content of the model's reply
 * @throws {Error} On misconfiguration, connection failure, or a non-OK response
 */
export async function classifyViaCustomEndpoint({ url, key, model, useProxy = false }, systemPrompt, userPrompt) {
    const endpoint = buildChatCompletionsUrl(url);

    if (!endpoint) {
        throw new Error('Classifier URL is not set. Add it in Expressions Plus settings.');
    }
    if (!model) {
        throw new Error('Classifier model is not set. Add it in Expressions Plus settings.');
    }

    const authHeaders = { 'Content-Type': 'application/json' };
    if (key) {
        authHeaders['Authorization'] = `Bearer ${key}`;
    }

    const messages = [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
    ];

    // ── Attempt 1: streaming ──────────────────────────────────────────
    const streamBody = JSON.stringify({
        model,
        messages,
        temperature: 0.2,
        stream: true,
    });

    let response = await postWithFallback(endpoint, authHeaders, streamBody, useProxy);
    if (!response.ok) {
        await throwForResponse(response, endpoint);
    }

    let content = '';
    if (response.body && typeof response.body.getReader === 'function') {
        content = await readStream(response);
    }
    if (content && content.trim()) {
        return String(content);
    }

    // ── Attempt 2: non-streaming, with the reasoning switch ───────────
    // Some providers ignore stream:true, or stream nothing useful. Reasoning
    // models (GLM etc.) can burn the budget thinking; this switch is Z.ai's
    // documented flag and other providers ignore unknown fields.
    console.warn('[expressions-plus] Streaming produced no content; retrying non-streaming.');
    const plainBody = JSON.stringify({
        model,
        messages,
        temperature: 0.2,
        max_tokens: 512,
        stream: false,
        thinking: { type: 'disabled' },
    });

    response = await postWithFallback(endpoint, authHeaders, plainBody, useProxy);
    if (!response.ok) {
        await throwForResponse(response, endpoint);
    }

    const data = await response.json().catch(() => null);
    const message = data?.choices?.[0]?.message;
    content = message?.content;

    // Fallback for reasoning models that ignore the thinking-disable flag:
    // the answer (or at least the label) lives in reasoning_content.
    if ((!content || !String(content).trim()) && message?.reasoning_content) {
        content = message.reasoning_content;
    }

    if (!content || !String(content).trim()) {
        const finishReason = data?.choices?.[0]?.finish_reason;
        throw new Error(`Classifier returned an empty response${finishReason ? ` (finish_reason: ${finishReason})` : ''}.`);
    }

    return String(content);
}

/**
 * Tests a custom endpoint configuration by sending a trivial request.
 * @param {{url: string, key: string, model: string, useProxy?: boolean}} config
 * @returns {Promise<{success: boolean, message: string}>}
 */
export async function testCustomEndpoint({ url, key, model, useProxy = false }) {
    try {
        const result = await classifyViaCustomEndpoint(
            { url, key, model, useProxy },
            'Reply with exactly one word: ok',
            'ping',
        );
        return { success: true, message: `Connected (${buildChatCompletionsUrl(url)}). Model replied: "${result.trim().slice(0, 60)}"` };
    } catch (error) {
        return { success: false, message: error.message };
    }
}
