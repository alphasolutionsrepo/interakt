// src/features/ai-service/ai-service.service.ts

/**
 * AI Service - Unified Entry Point
 * 
 * Provides a single, consistent API for all AI operations.
 * Handles provider resolution, caching, analytics, and resilience.
 * 
 * USAGE:
 * - Use system defaults: generateText("prompt")
 * - Override provider: generateText("prompt", { providerKey: "ollama" })
 * - Override model: generateText("prompt", { providerId: "...", modelId: 123 })
 */

import { v4 as uuidv4 } from 'uuid';
import { createLogger } from '@/shared/logger/logger';
import {
    getProviderConfigById,
    getProviderByKey,
    getModelById,
    getResolvedDefaults,
} from '@/features/ai-providers/ai-providers.service';
import { withProviderKey } from '@/features/ai-providers/provider-key';
import { defaultConnectionType } from '@/features/ai-providers/ai-providers.validation';
import { CallerTimeoutError, CancelledRequestError, getAdapter, StreamStalledError } from './adapters';
import { waitAsAsked, withResilience, withRetry } from './ai-service.resilience';
import { trackUsage, updateRealtimeMetrics } from './ai-service.analytics';
import { processEmbeddingBatches } from './utils/batch-processor';
import { estimateChatUsage } from './utils/token-counter';
import { AI_SERVICE_DEFAULTS } from './ai-service.validation';
import { traceGenerateText, traceChat as traceChatSpan, traceStreamChat, traceGenerateEmbeddings } from './ai-service.tracing';
import { ATTR } from '@/features/telemetry';
import { redactedForStorage } from '@/features/telemetry/log-content';
import {
    AIServiceError,
    type TextGenerationOptions,
    type TextGenerationResult,
    type ChatOptions,
    type ChatResult,
    type ChatRequest,
    type ChatMessage,
    type ChatStreamChunk,
    type EmbeddingOptions,
    type EmbeddingBatchResult,
    type EmbeddingResult,
    type ResolvedProviderConfig,
    type AdapterConfig,
    type AIUsageMetrics,
} from './ai-service.types';

const logger = createLogger('ai-service');

/** The caller context every usage row carries, taken from the call's options */
function usageContext(
    options?: Pick<AIUsageMetrics, 'userId' | 'sessionId' | 'feature' | 'prompts'>,
): Pick<AIUsageMetrics, 'userId' | 'sessionId' | 'feature' | 'prompts'> {
    return {
        userId: options?.userId,
        sessionId: options?.sessionId,
        feature: options?.feature,
        prompts: options?.prompts,
    };
}

// ============================================================================
// PROVIDER RESOLUTION
// ============================================================================

/**
 * Resolve provider configuration from options or system defaults
 */
async function resolveProviderConfig(
    operation: 'text' | 'chat' | 'embedding',
    options?: {
        providerId?: string;
        modelId?: number;
        providerKey?: string;
        modelKey?: string;
        timeout?: number;
        maxRetries?: number;
    }
): Promise<ResolvedProviderConfig> {
    let providerId: string | undefined;
    let modelId: number | undefined;

    // Priority: explicit IDs > explicit keys > system defaults
    if (options?.providerId && options?.modelId) {
        providerId = options.providerId;
        modelId = options.modelId;
    } else if (options?.providerKey && options?.modelKey) {
        // Look up by keys
        const provider = await getProviderByKey(options.providerKey);
        if (!provider) {
            throw new AIServiceError(
                `Provider not found: ${options.providerKey}`,
                'PROVIDER_NOT_FOUND',
                undefined,
                options.providerKey
            );
        }
        providerId = provider.id;

        // Find model by key within provider
        // Note: This requires the model to be loaded with provider
        const providerWithModels = await getProviderByKey(options.providerKey);
        if (providerWithModels) {
            // For now, we'll need to look up model separately
            // TODO: Optimize by adding getModelByKey
            throw new AIServiceError(
                'Model lookup by key not yet implemented - use modelId',
                'MODEL_NOT_FOUND'
            );
        }
    } else {
        // Use system defaults
        const defaults = await getResolvedDefaults();

        switch (operation) {
            case 'text':
                providerId = defaults.text.providerId ?? undefined;
                modelId = defaults.text.modelId ?? undefined;
                break;
            case 'chat':
                providerId = defaults.chat.providerId ?? undefined;
                modelId = defaults.chat.modelId ?? undefined;
                break;
            case 'embedding':
                providerId = defaults.embedding.providerId ?? undefined;
                modelId = defaults.embedding.modelId ?? undefined;
                break;
        }
    }

    if (!providerId || !modelId) {
        throw new AIServiceError(
            `No ${operation} provider configured. Set system defaults or provide explicit provider/model.`,
            'PROVIDER_NOT_FOUND'
        );
    }

    // Load provider details (using internal config function to get apiKey)
    const stored = await getProviderConfigById(providerId);
    if (!stored) {
        throw new AIServiceError(
            `Provider not found: ${providerId}`,
            'PROVIDER_NOT_FOUND',
            providerId
        );
    }

    if (!stored.isEnabled) {
        throw new AIServiceError(
            `Provider is disabled: ${stored.providerKey}`,
            'PROVIDER_DISABLED',
            providerId,
            stored.providerKey
        );
    }

    // Its API key, read from the Secrets Vault
    const provider = await withProviderKey(stored);

    // Load model details
    const model = await getModelById(modelId);
    if (!model) {
        throw new AIServiceError(
            `Model not found: ${modelId}`,
            'MODEL_NOT_FOUND',
            providerId
        );
    }

    // Debug log for capabilities troubleshooting
    logger.debug('Resolved model config', {
        modelId: model.id,
        modelKey: model.modelKey,
        capabilities: model.capabilities,
    });

    return {
        providerId: provider.id,
        providerKey: provider.providerKey,
        // A provider cached before connection types has none yet: its key picked the adapter then
        connectionType: provider.connectionType ?? defaultConnectionType(provider.providerKey),
        modelId: model.id,
        modelKey: model.modelKey,
        baseUrl: provider.baseUrl,
        apiKey: provider.apiKey ?? undefined,
        timeout: options?.timeout ?? (provider.settings as Record<string, unknown>)?.timeout as number ?? AI_SERVICE_DEFAULTS.timeout,
        maxRetries: options?.maxRetries ?? AI_SERVICE_DEFAULTS.maxRetries,
        settings: provider.settings as Record<string, unknown>,
        capabilities: model.capabilities as Record<string, unknown> ?? {},
        dimensions: model.dimensions ?? undefined,
        canShortenVectors: model.canShortenVectors === true,
    };
}

/**
 * Create adapter config from resolved provider config
 */
function toAdapterConfig(config: ResolvedProviderConfig): AdapterConfig {
    return {
        providerKey: config.providerKey,
        baseUrl: config.baseUrl,
        apiKey: config.apiKey,
        modelKey: config.modelKey,
        timeout: config.timeout,
        settings: config.settings,
        capabilities: config.capabilities,
    };
}

// ============================================================================
// TEXT GENERATION
// ============================================================================

/**
 * Generate text using the configured or specified AI provider
 * 
 * @param prompt - The prompt to generate text from
 * @param options - Generation options (provider, model, temperature, etc.)
 * @returns Generated text with usage metadata
 * 
 * @example
 * // Use system defaults
 * const result = await generateText("Explain quantum computing in simple terms");
 * 
 * // Override provider
 * const result = await generateText("Write a poem", {
 *   providerKey: "ollama",
 *   temperature: 0.9,
 * });
 */
export async function generateText(
    prompt: string,
    options?: TextGenerationOptions
): Promise<TextGenerationResult> {
    const requestId = uuidv4();
    const startTime = Date.now();

    let config: ResolvedProviderConfig | undefined;

    try {
        // Resolve provider configuration
        config = await resolveProviderConfig('text', options);

        logger.debug('Generating text', {
            requestId,
            provider: config.providerKey,
            model: config.modelKey,
        });

        // Get adapter
        const adapter = getAdapter(config.connectionType);

        // Execute with resilience (circuit breaker + retry), wrapped in OTel span
        const response = await traceGenerateText(config, async (span) => {
            const result = await withResilience(
                () => adapter.generateText(
                    {
                        prompt,
                        maxTokens: options?.maxTokens,
                        temperature: options?.temperature,
                        topP: options?.topP,
                        stopSequences: options?.stopSequences,
                        systemPrompt: options?.systemPrompt,
                    },
                    toAdapterConfig(config!)
                ),
                {
                    providerId: config!.providerId,
                    providerKey: config!.providerKey,
                    retry: { maxRetries: config!.maxRetries },
                }
            );
            span.setAttribute(ATTR.AI_INPUT_TOKENS, result.usage.inputTokens);
            span.setAttribute(ATTR.AI_OUTPUT_TOKENS, result.usage.outputTokens);
            span.setAttribute(ATTR.AI_TOTAL_TOKENS, result.usage.totalTokens);
            return result;
        }, { experienceId: options?.experienceId });

        const durationMs = Date.now() - startTime;

        // Track analytics
        const metrics: AIUsageMetrics = {
            requestId,
            operation: 'text',
            providerId: config.providerId,
            providerKey: config.providerKey,
            modelId: config.modelId,
            modelKey: config.modelKey,
            inputTokens: response.usage.inputTokens,
            outputTokens: response.usage.outputTokens,
            totalTokens: response.usage.totalTokens,
            durationMs,
            success: true,
            ...usageContext(options),
            metadata: {
                maxTokens: options?.maxTokens,
                temperature: options?.temperature,
            },
        };
        // Fire-and-forget tracking - no await to avoid blocking
        void trackUsage(metrics);
        updateRealtimeMetrics(metrics);

        return {
            text: response.text,
            usage: response.usage,
            finishReason: response.finishReason,
            metadata: {
                requestId,
                providerId: config.providerId,
                providerKey: config.providerKey,
                modelId: config.modelId,
                modelKey: config.modelKey,
                durationMs,
            },
        };
    } catch (error) {
        const durationMs = Date.now() - startTime;

        // Track failed request
        if (config) {
            const err = error as AIServiceError;
            const metrics: AIUsageMetrics = {
                requestId,
                operation: 'text',
                providerId: config.providerId,
                providerKey: config.providerKey,
                modelId: config.modelId,
                modelKey: config.modelKey,
                inputTokens: 0,
                outputTokens: 0,
                totalTokens: 0,
                durationMs,
                success: false,
                errorCode: err.code,
                errorMessage: storedErrorText(err, error, options?.experienceId),
                ...usageContext(options),
            };
            // Fire-and-forget tracking - no await to avoid blocking
            void trackUsage(metrics);
            updateRealtimeMetrics(metrics);
        }

        // Passed on: whoever handles it logs it (the API answer, the chat step, the summary stream)
        logger.debug('Text generation failed', { requestId, err: error });
        throw error;
    }
}

// ============================================================================
// CHAT COMPLETION
// ============================================================================

/**
 * Chat completion (non-streaming)
 * 
 * @param messages - Conversation messages
 * @param options - Chat options
 * @returns Assistant's response with usage metadata
 * 
 * @example
 * const result = await chat([
 *   { role: "system", content: "You are a helpful assistant." },
 *   { role: "user", content: "What is the capital of France?" },
 * ]);
 */
export async function chat(
    messages: ChatMessage[],
    options?: ChatOptions
): Promise<ChatResult> {
    const requestId = uuidv4();
    const startTime = Date.now();

    let config: ResolvedProviderConfig | undefined;

    try {
        config = await resolveProviderConfig('chat', options);

        logger.debug('Chat completion', {
            requestId,
            provider: config.providerKey,
            model: config.modelKey,
            messageCount: messages.length,
        });

        const adapter = getAdapter(config.connectionType);

        const response = await traceChatSpan(
            config,
            { messageCount: messages.length, hasTools: !!options?.tools?.length, experienceId: options?.experienceId, feature: options?.feature, messages },
            async (span) => {
                let result;
                try {
                    result = await withResilience(
                        () => adapter.chat(
                            {
                                messages,
                                maxTokens: options?.maxTokens,
                                temperature: options?.temperature,
                                topP: options?.topP,
                                stopSequences: options?.stopSequences,
                                stream: false,
                                tools: options?.tools,
                                toolChoice: options?.toolChoice,
                                responseFormat: options?.responseFormat,
                                signal: options?.signal,
                            },
                            toAdapterConfig(config!)
                        ),
                        {
                            providerId: config!.providerId,
                            providerKey: config!.providerKey,
                            retry: { maxRetries: config!.maxRetries },
                            signal: options?.signal,
                        }
                    );
                } catch (error) {
                    // The caller went away: the call stopped, it didn't fail, so the span isn't
                    // an error. Thrown again below, once the span has ended.
                    if (!(error instanceof CancelledRequestError)) throw error;
                    span.setAttribute(ATTR.AI_CANCELLED, true);
                    return { cancelled: error };
                }
                span.setAttribute(ATTR.AI_INPUT_TOKENS, result.usage.inputTokens);
                span.setAttribute(ATTR.AI_OUTPUT_TOKENS, result.usage.outputTokens);
                span.setAttribute(ATTR.AI_TOTAL_TOKENS, result.usage.totalTokens);
                return result;
            }
        );
        if ('cancelled' in response) throw response.cancelled;

        const durationMs = Date.now() - startTime;

        const metrics: AIUsageMetrics = {
            requestId,
            operation: 'chat',
            providerId: config.providerId,
            providerKey: config.providerKey,
            modelId: config.modelId,
            modelKey: config.modelKey,
            inputTokens: response.usage.inputTokens,
            outputTokens: response.usage.outputTokens,
            totalTokens: response.usage.totalTokens,
            durationMs,
            success: true,
            ...usageContext(options),
            metadata: {
                messageCount: messages.length,
                maxTokens: options?.maxTokens,
                temperature: options?.temperature,
            },
        };
        void trackUsage(metrics);
        updateRealtimeMetrics(metrics);

        return {
            message: response.message,
            usage: response.usage,
            finishReason: response.finishReason,
            toolCalls: response.toolCalls,
            metadata: {
                requestId,
                providerId: config.providerId,
                providerKey: config.providerKey,
                modelId: config.modelId,
                modelKey: config.modelKey,
                durationMs,
            },
        };
    } catch (error) {
        const durationMs = Date.now() - startTime;

        if (config && error instanceof CancelledRequestError) {
            // Not a failure: recorded as a cancelled call, like a stream the caller left. The
            // model read the prompt before the cancel; what it wrote is unknown.
            const usage = estimateChatUsage(messages, '', config.modelKey);
            const metrics: AIUsageMetrics = {
                requestId,
                operation: 'chat',
                providerId: config.providerId,
                providerKey: config.providerKey,
                modelId: config.modelId,
                modelKey: config.modelKey,
                inputTokens: usage.inputTokens,
                outputTokens: 0,
                totalTokens: usage.inputTokens,
                durationMs,
                success: true,
                ...usageContext(options),
                metadata: { messageCount: messages.length, cancelled: true, usageEstimated: true },
            };
            void trackUsage(metrics);
            updateRealtimeMetrics(metrics);
        } else if (config) {
            const err = error as AIServiceError;
            // Stopped by the caller's own time limit: the model read the prompt, as on a cancel
            const stopped = error instanceof CallerTimeoutError;
            const inputTokens = stopped ? estimateChatUsage(messages, '', config.modelKey).inputTokens : 0;
            const metrics: AIUsageMetrics = {
                requestId,
                operation: 'chat',
                providerId: config.providerId,
                providerKey: config.providerKey,
                modelId: config.modelId,
                modelKey: config.modelKey,
                inputTokens,
                outputTokens: 0,
                totalTokens: inputTokens,
                durationMs,
                success: false,
                errorCode: err.code,
                errorMessage: storedErrorText(err, error, options?.experienceId),
                ...usageContext(options),
                ...(stopped && { metadata: { messageCount: messages.length, usageEstimated: true } }),
            };
            void trackUsage(metrics);
            updateRealtimeMetrics(metrics);
        }

        // Passed on: whoever handles it logs it (the API answer, the chat step, the summary stream)
        logger.debug('Chat completion failed', { requestId, err: error });
        throw error;
    }
}

/**
 * Stream chat completion
 * 
 * @param messages - Conversation messages
 * @param options - Chat options
 * @returns Async generator yielding response chunks
 * 
 * @example
 * for await (const chunk of streamChat(messages)) {
 *   process.stdout.write(chunk.content);
 *   if (chunk.done) {
 *     console.log("\nTokens used:", chunk.usage?.totalTokens);
 *   }
 * }
 */
export async function* streamChat(
    messages: ChatMessage[],
    options?: ChatOptions
): AsyncGenerator<ChatStreamChunk, void, unknown> {
    const requestId = uuidv4();
    const startTime = Date.now();
    const firstChunkTime = { value: 0 };

    let config: ResolvedProviderConfig | undefined;
    let lastChunk: ChatStreamChunk | undefined;
    let streamedText = '';
    let ended = false;
    let failed = false;

    try {
        config = await resolveProviderConfig('chat', options);

        logger.debug('Streaming chat', {
            requestId,
            provider: config.providerKey,
            model: config.modelKey,
            messageCount: messages.length,
            hasTools: !!options?.tools?.length,
            toolNames: options?.tools?.map(t => t.name),
            toolChoice: options?.toolChoice,
        });

        const adapter = getAdapter(config.connectionType);

        // Streaming with OTel tracing — span lives across the generator lifecycle.
        // We retry on connection-establishment errors (i.e. failures *before* the
        // first chunk yields) so transient 5xx / NETWORK_ERROR / RATE_LIMITED on
        // the initial request gets another shot. Once any chunk has yielded we
        // bubble — retrying mid-stream would corrupt the user-visible output.
        const tracedStream = traceStreamChat(
            config,
            { messageCount: messages.length, hasTools: !!options?.tools?.length, messages, experienceId: options?.experienceId },
            async function* () {
                let yielded = false;
                const request: ChatRequest = {
                    messages,
                    maxTokens: options?.maxTokens,
                    temperature: options?.temperature,
                    topP: options?.topP,
                    stopSequences: options?.stopSequences,
                    stream: true,
                    tools: options?.tools,
                    toolChoice: options?.toolChoice,
                    responseFormat: options?.responseFormat,
                    signal: options?.signal,
                };
                const innerStream = await withRetry(
                    async () => adapter.streamChat(
                        request,
                        toAdapterConfig(config!)
                    ),
                    { maxRetries: config!.maxRetries },
                    options?.signal,
                );
                try {
                    for await (const chunk of innerStream) {
                        yielded = true;
                        yield chunk;
                    }
                } catch (err) {
                    // The caller cancelled: the request was aborted on purpose, so
                    // the stream just ends (no error, no retry)
                    if (options?.signal?.aborted) return;
                    // If the error fired before any chunk, the connection never
                    // produced output — withRetry above won't catch this case
                    // because adapter.streamChat returns the iterator lazily.
                    // Fall through to a single retry of the whole iteration.
                    if (yielded) throw err;
                    // A stream that went quiet already waited its full silence limit: a retry
                    // would make the caller wait that long again
                    if (err instanceof StreamStalledError) throw err;
                    // As long as the provider asked (Retry-After); a longer wait than any retry ends it here
                    await waitAsAsked(err, options?.signal);
                    // The caller left during the wait: the stream just ends, as a cancel does
                    if (options?.signal?.aborted) return;
                    // A retry, not a failure: if the retry fails too, whoever handles it logs it
                    logger.info('Stream errored before first chunk — retrying once', {
                        provider: config!.providerKey,
                        err,
                    });
                    try {
                        yield* adapter.streamChat(request, toAdapterConfig(config!));
                    } catch (retryErr) {
                        // A cancel during the retry ends the stream the same way
                        if (options?.signal?.aborted) return;
                        throw retryErr;
                    }
                }
            }
        );

        for await (const chunk of tracedStream) {
            // Track time to first token
            if (firstChunkTime.value === 0 && chunk.content) {
                firstChunkTime.value = Date.now() - startTime;
            }
            streamedText += chunk.content;

            // Transform to external format with metadata
            const outputChunk: ChatStreamChunk = {
                content: chunk.content,
                done: chunk.done,
                usage: chunk.usage,
                finishReason: chunk.finishReason,
                toolCalls: chunk.toolCalls,
                metadata: chunk.done ? {
                    requestId,
                    providerId: config!.providerId,
                    providerKey: config!.providerKey,
                    modelId: config!.modelId,
                    modelKey: config!.modelKey,
                    durationMs: Date.now() - startTime,
                    timeToFirstToken: firstChunkTime.value,
                } : undefined,
            };

            lastChunk = outputChunk;
            yield outputChunk;
        }
        ended = true;
    } catch (error) {
        failed = true;
        const durationMs = Date.now() - startTime;

        if (config) {
            const err = error as AIServiceError;
            const metrics: AIUsageMetrics = {
                requestId,
                operation: 'chat',
                providerId: config.providerId,
                providerKey: config.providerKey,
                modelId: config.modelId,
                modelKey: config.modelKey,
                inputTokens: 0,
                outputTokens: 0,
                totalTokens: 0,
                durationMs,
                success: false,
                errorCode: err.code,
                errorMessage: storedErrorText(err, error, options?.experienceId),
                ...usageContext(options),
                metadata: { streaming: true },
            };
            void trackUsage(metrics);
            updateRealtimeMetrics(metrics);
        }

        // Passed on: whoever handles it logs it (the API answer, the chat step, the summary stream)
        logger.debug('Streaming chat failed', { requestId, err: error });
        throw error;
    } finally {
        // Usage is recorded however the stream ends. The caller may stop reading
        // (a break closes this generator, so nothing after the loop runs) or abort
        // its signal; the model still did the work up to that point.
        if (config && !failed) {
            const complete = lastChunk?.done === true;
            const cancelled = !complete && (!ended || options?.signal?.aborted === true);
            // The stream ran out with no final chunk and nobody cancelled: the answer was cut
            // short, so it is not a finished call (results do not count it as one)
            const cutShort = !complete && !cancelled;
            const usage = complete
                ? lastChunk!.usage
                : estimateChatUsage(messages, streamedText, config.modelKey);
            const metrics: AIUsageMetrics = {
                requestId,
                operation: 'chat',
                providerId: config.providerId,
                providerKey: config.providerKey,
                modelId: config.modelId,
                modelKey: config.modelKey,
                inputTokens: usage?.inputTokens ?? 0,
                outputTokens: usage?.outputTokens ?? 0,
                totalTokens: usage?.totalTokens ?? 0,
                durationMs: Date.now() - startTime,
                // None when no text arrived (e.g. cancelled while the model read the prompt)
                timeToFirstToken: firstChunkTime.value || undefined,
                success: !cutShort,
                ...(cutShort && { errorCode: 'NETWORK_ERROR', errorMessage: 'The stream ended before the model finished' }),
                ...usageContext(options),
                metadata: {
                    ...options?.usageMetadata?.(),
                    streaming: true,
                    messageCount: messages.length,
                    ...(cancelled && { cancelled: true }),
                    ...(!complete && { usageEstimated: true }),
                },
            };
            void trackUsage(metrics);
            updateRealtimeMetrics(metrics);
        }
    }
}

// ============================================================================
// EMBEDDINGS
// ============================================================================

/**
 * Generate embeddings for multiple texts
 * 
 * Automatically handles batching for large requests.
 * 
 * @param texts - Array of texts to embed
 * @param options - Embedding options
 * @returns Embedding results with usage metadata
 * 
 * @example
 * // Embed documents for search indexing
 * const result = await generateEmbeddings(
 *   documents.map(d => d.content),
 *   { feature: 'search_indexing' }
 * );
 * 
 * // Use embeddings
 * documents.forEach((doc, i) => {
 *   doc.embedding = result.embeddings[i].vector;
 * });
 */
export async function generateEmbeddings(
    texts: string[],
    options: EmbeddingOptions
): Promise<EmbeddingBatchResult> {
    const requestId = uuidv4();
    const startTime = Date.now();

    let config: ResolvedProviderConfig | undefined;

    try {
        config = await resolveProviderConfig('embedding', options);

        const batchSize = options?.batchSize ?? AI_SERVICE_DEFAULTS.embeddingBatchSize;

        logger.debug('Generating embeddings', {
            requestId,
            provider: config.providerKey,
            model: config.modelKey,
            textCount: texts.length,
            batchSize,
        });

        const adapter = getAdapter(config.connectionType);
        const adapterConfig = toAdapterConfig(config);

        // The size wanted: the caller's, else the one registered for the model. It is sent to
        // the provider only for a model marked able to shorten its vectors; any other keeps
        // its own size, and a wrong one is reported below.
        const expectedDimensions = options?.dimensions ?? config.dimensions;
        const requestedDimensions = config.canShortenVectors ? expectedDimensions : undefined;

        // Use batch processor for large requests
        if (texts.length > batchSize) {
            logger.info('Processing embeddings in batches', {
                requestId,
                totalTexts: texts.length,
                batchSize,
                totalBatches: Math.ceil(texts.length / batchSize),
            });
        }

        const batchResult = await traceGenerateEmbeddings(config, async (span) => {
          return processEmbeddingBatches({
            texts,
            batchSize,
            embeddingFn: async (batch) => {
                const response = await withResilience(
                    () => adapter.generateEmbeddings(
                        { texts: batch, ...(requestedDimensions && { dimensions: requestedDimensions }) },
                        adapterConfig
                    ),
                    {
                        providerId: config!.providerId,
                        providerKey: config!.providerKey,
                        retry: { maxRetries: config!.maxRetries },
                    }
                );
                return response.embeddings;
            },
            onProgress: (progress) => {
                logger.debug('Embedding progress', {
                    requestId,
                    ...progress,
                });
            },
          });
        }, { feature: options?.feature, experienceId: options?.experienceId });

        const durationMs = Date.now() - startTime;

        // Get dimensions from first embedding
        const dimensions = batchResult.embeddings[0]?.length ?? 0;

        // Validate dimensions if expected
        if (expectedDimensions && dimensions !== expectedDimensions) {
            logger.warn('Embedding dimensions mismatch', {
                expected: expectedDimensions,
                actual: dimensions,
            });
        }

        // Estimate token usage (embeddings don't return exact counts)
        const estimatedTokens = Math.ceil(
            texts.reduce((acc, text) => acc + text.length, 0) / 4
        );

        const metrics: AIUsageMetrics = {
            requestId,
            operation: 'embedding',
            providerId: config.providerId,
            providerKey: config.providerKey,
            modelId: config.modelId,
            modelKey: config.modelKey,
            inputTokens: estimatedTokens,
            outputTokens: 0,
            totalTokens: estimatedTokens,
            durationMs,
            success: true,
            ...usageContext(options),
            metadata: {
                batchSize,
                textCount: texts.length,
                dimensions,
            },
        };
        void trackUsage(metrics);
        updateRealtimeMetrics(metrics);

        // Transform to result format
        const embeddings: EmbeddingResult[] = batchResult.embeddings.map((vector, index) => ({
            vector,
            index,
        }));

        return {
            embeddings,
            usage: {
                inputTokens: estimatedTokens,
                outputTokens: 0,
                totalTokens: estimatedTokens,
            },
            metadata: {
                requestId,
                providerId: config.providerId,
                providerKey: config.providerKey,
                modelId: config.modelId,
                modelKey: config.modelKey,
                durationMs,
                batchSize: texts.length,
                dimensions,
            },
        };
    } catch (error) {
        const durationMs = Date.now() - startTime;

        if (config) {
            const err = error as AIServiceError;
            const metrics: AIUsageMetrics = {
                requestId,
                operation: 'embedding',
                providerId: config.providerId,
                providerKey: config.providerKey,
                modelId: config.modelId,
                modelKey: config.modelKey,
                inputTokens: 0,
                outputTokens: 0,
                totalTokens: 0,
                durationMs,
                success: false,
                errorCode: err.code,
                errorMessage: storedErrorText(err, error, options?.experienceId),
                ...usageContext(options),
            };
            void trackUsage(metrics);
            updateRealtimeMetrics(metrics);
        }

        // Passed on: whoever handles it logs it (the API answer, the chat step, the summary stream)
        logger.debug('Embedding generation failed', { requestId, err: error });
        throw error;
    }
}

/**
 * Generate embedding for a single text
 * 
 * Convenience wrapper around generateEmbeddings for single texts.
 * 
 * @param text - Text to embed
 * @param options - Embedding options
 * @returns The embedding vector
 * 
 * @example
 * const queryVector = await generateEmbedding("search query");
 */
export async function generateEmbedding(
    text: string,
    options: EmbeddingOptions
): Promise<number[]> {
    const result = await generateEmbeddings([text], options);
    return result.embeddings[0].vector;
}
/**
 * A provider's error as the usage record stores it. A model can echo the text it was sent (an
 * embedding of the visitor's query), so below 'full' telemetry what the visitor typed (known
 * from the search the call runs in) is replaced by its placeholder.
 */
function storedErrorText(err: AIServiceError, error: unknown, experienceId?: string): string {
    return redactedForStorage(err.message, experienceId, { error }).text;
}
