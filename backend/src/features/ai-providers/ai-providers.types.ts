// src/features/ai-providers/ai-providers.types.ts

/**
 * AI Providers Feature - Type Definitions
 * Domain types and re-exports of validation-inferred types
 * 
 * Following the same pattern as data-templates.types.ts
 */

// ============================================================================
// RE-EXPORT VALIDATION TYPES (Single Source of Truth for DTOs)
// ============================================================================

export type {
  // Enum types
  AIModelType,
  AIAuthType,
  AIProviderType,
  AIConnectionType,
  AIDefaultPurpose,
  
  // Provider DTOs
  CreateAIProviderInput,
  UpdateAIProviderInput,
  
  // Model DTOs
  CreateAIModelInput,
  UpdateAIModelInput,
  
  // System defaults DTOs
  UpdateSystemDefaultsInput,
  SetDefaultInput,
  SetDefaultBodyInput,
  
  // Query types
  ListProvidersQueryInput,
  ListModelsQueryInput,
  GetModelsForPurposeQueryInput,
  
  // Action types
  TestConnectionInput,
  DiscoverModelsInput,
  
  // Param types
  ProviderIdParam,
  ModelIdParam,
} from './ai-providers.validation';

// Re-export enum values for use in seeds, UI, etc.
export {
  AI_MODEL_TYPES,
  AI_AUTH_TYPES,
  AI_PROVIDER_TYPES,
  AI_DEFAULT_PURPOSES,
} from './ai-providers.validation';

// ============================================================================
// RE-EXPORT DATABASE TYPES (Single Source of Truth for Entities)
// ============================================================================

export type {
  // Provider types
  AIProvider,
  NewAIProvider,
  UpdateAIProvider,
  
  // Model types
  AIProviderModel,
  NewAIProviderModel,
  UpdateAIProviderModel,
  
  // System defaults types
  SystemDefaults,
  NewSystemDefaults,
  UpdateSystemDefaults,
  
  // Extended types
  AIProviderWithModels,
  SystemDefaultsWithDetails,
  
  // JSON field types
  AIProviderSettings,
  AIModelCapabilities,
} from '@/db/schema/ai-providers.schema';

// ============================================================================
// API RESPONSE TYPES (Domain-specific)
// ============================================================================

import type { AIModelType, AIAuthType, AIProviderType, AIConnectionType, AIDefaultPurpose } from './ai-providers.validation';

/**
 * AI Provider response (safe for API - no sensitive data exposed)
 */
export interface AIProviderResponse {
  id: string;
  providerKey: string;
  displayName: string;
  description: string | null;
  providerType: AIProviderType;
  connectionType: AIConnectionType;
  authType: AIAuthType;
  baseUrl: string;
  hasApiKey: boolean; // Indicates if API key is set, without exposing it
  /** Name of the Secrets Vault secret holding the key (never its value) */
  apiKeySecret: string | null;
  /** The secret was made for this provider from a typed key (false: one the admin chose) */
  apiKeySecretManaged: boolean;
  isEnabled: boolean;
  settings: AIProviderSettings;
  lastConnectionCheck: Date | null;
  lastConnectionStatus: string | null;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * AI Provider with models (for list views)
 */
export interface AIProviderWithModelsResponse extends AIProviderResponse {
  models: AIProviderModelResponse[];
  modelCount: number;
  enabledModelCount: number;
}

/**
 * AI Model response
 */
export interface AIProviderModelResponse {
  id: number;
  providerId: string;
  modelKey: string;
  displayName: string;
  description: string | null;
  modelType: AIModelType;
  dimensions: number | null;
  /** The model returns shorter vectors when asked; only such models are sent a vector size */
  canShortenVectors: boolean;
  capabilities: AIModelCapabilities;
  isAvailable: boolean;
  isDiscovered: boolean;
  sortOrder: number;
  // Pricing for cost estimation (admin-configured)
  inputCostPerMillionTokens: number | null;
  outputCostPerMillionTokens: number | null;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * AI Model with provider info (for dropdowns)
 */
export interface AIModelWithProviderResponse extends AIProviderModelResponse {
  provider: {
    id: string;
    providerKey: string;
    displayName: string;
    isEnabled: boolean;
  };
}

/**
 * System defaults response with resolved details
 */
export interface SystemDefaultsResponse {
  id: string;
  
  // Text generation defaults
  defaultTextProviderId: string | null;
  defaultTextModelId: number | null;
  defaultTextProvider: AIProviderResponse | null;
  defaultTextModel: AIProviderModelResponse | null;
  
  // Embedding defaults
  defaultEmbeddingProviderId: string | null;
  defaultEmbeddingModelId: number | null;
  defaultEmbeddingProvider: AIProviderResponse | null;
  defaultEmbeddingModel: AIProviderModelResponse | null;
  
  // Chat defaults
  defaultChatProviderId: string | null;
  defaultChatModelId: number | null;
  defaultChatProvider: AIProviderResponse | null;
  defaultChatModel: AIProviderModelResponse | null;
  
  updatedAt: Date;
}

/**
 * Simplified defaults for common use (cached in memory)
 */
export interface ResolvedSystemDefaults {
  text: {
    providerId: string | null;
    providerKey: string | null;
    modelId: number | null;
    modelKey: string | null;
  };
  embedding: {
    providerId: string | null;
    providerKey: string | null;
    modelId: number | null;
    modelKey: string | null;
    dimensions: number | null;
  };
  chat: {
    providerId: string | null;
    providerKey: string | null;
    modelId: number | null;
    modelKey: string | null;
  };
}

// ============================================================================
// OLLAMA-SPECIFIC TYPES
// ============================================================================

/**
 * Ollama model info from /api/tags endpoint
 */
export interface OllamaModelInfo {
  name: string;
  model: string;
  modified_at: string;
  size: number;
  digest: string;
  details: {
    parent_model: string;
    format: string;
    family: string;
    families: string[];
    parameter_size: string;
    quantization_level: string;
  };
  /** What the model can do ("completion", "embedding", "tools", ...): newer Ollama versions list them */
  capabilities?: string[];
}

/**
 * Ollama /api/tags response
 */
export interface OllamaTagsResponse {
  models: OllamaModelInfo[];
}

/**
 * Result of model discovery (Ollama or an OpenAI-compatible /models list)
 */
export interface ModelDiscoveryResult {
  success: boolean;
  modelsFound: number;
  modelsAdded: number;
  modelsUpdated: number;
  modelsRemoved: number;
  errors: string[];
  /** Models added that need the admin before they can be used (an embedding model's dimensions) */
  needsSetup: string[];
  /** Listed models that are switched off and that discovery leaves off (an admin's choice, or added off) */
  leftOff: string[];
  /** New models added switched off (a cloud provider): the admin switches on the ones wanted */
  addedOff: string[];
}

// ============================================================================
// CONNECTION TEST TYPES
// ============================================================================

/**
 * Result of provider connection test
 */
export interface ConnectionTestResult {
  providerId: string;
  providerKey: string;
  success: boolean;
  message: string;
  responseTimeMs: number;
  details?: {
    version?: string;
    modelsAvailable?: number;
    error?: string;
  };
  testedAt: Date;
}

// ============================================================================
// UI METADATA (for display purposes)
// ============================================================================

/**
 * Display info for model types
 */
export const AI_MODEL_TYPE_INFO: Record<AIModelType, {
  label: string;
  description: string;
  icon: string;
}> = {
  text: {
    label: 'Text Generation',
    description: 'General text completion and generation',
    icon: 'type',
  },
  embedding: {
    label: 'Embedding',
    description: 'Vector embeddings for semantic search',
    icon: 'hash',
  },
  chat: {
    label: 'Chat',
    description: 'Conversational AI models',
    icon: 'message-circle',
  },
  vision: {
    label: 'Vision',
    description: 'Image understanding models',
    icon: 'eye',
  },
  guard: {
    label: 'Guard',
    description: 'Checks messages and replies for the guardrails: a guard model, or a chat model used as a judge',
    icon: 'shield-check',
  },
};

/**
 * Display info for default purposes
 */
export const AI_DEFAULT_PURPOSE_INFO: Record<AIDefaultPurpose, {
  label: string;
  description: string;
  recommendedModelType: AIModelType;
}> = {
  text_generation: {
    label: 'Text Generation',
    description: 'Default model for general text generation tasks',
    recommendedModelType: 'text',
  },
  embedding: {
    label: 'Embedding',
    description: 'Default model for creating vector embeddings (semantic search)',
    recommendedModelType: 'embedding',
  },
  chat: {
    label: 'Chat / Conversation',
    description: 'Default model for chat interfaces and conversational AI',
    recommendedModelType: 'chat',
  },
};

/**
 * Display info for provider types
 */
export const AI_PROVIDER_TYPE_INFO: Record<AIProviderType, {
  label: string;
  description: string;
  icon: string;
}> = {
  cloud: {
    label: 'Cloud Provider',
    description: 'External cloud-hosted AI service',
    icon: 'cloud',
  },
  local: {
    label: 'Local Provider',
    description: 'AI service running on local infrastructure',
    icon: 'server',
  },
};

/**
 * Display info for auth types
 */
export const AI_AUTH_TYPE_INFO: Record<AIAuthType, {
  label: string;
  description: string;
  requiresKey: boolean;
}> = {
  api_key: {
    label: 'API Key',
    description: 'Requires an API key for authentication',
    requiresKey: true,
  },
  none: {
    label: 'No Authentication',
    description: 'No authentication required',
    requiresKey: false,
  },
  oauth: {
    label: 'OAuth',
    description: 'OAuth-based authentication',
    requiresKey: false,
  },
};

// ============================================================================
// TYPE GUARDS
// ============================================================================

import { AI_MODEL_TYPES, AI_AUTH_TYPES, AI_PROVIDER_TYPES } from './ai-providers.validation';

import type { AIProviderSettings, AIModelCapabilities } from '@/db/schema/ai-providers.schema';

export function isValidModelType(type: string): type is AIModelType {
  return AI_MODEL_TYPES.includes(type as AIModelType);
}

export function isValidAuthType(type: string): type is AIAuthType {
  return AI_AUTH_TYPES.includes(type as AIAuthType);
}

export function isValidProviderType(type: string): type is AIProviderType {
  return AI_PROVIDER_TYPES.includes(type as AIProviderType);
}

export function isEmbeddingModel(model: AIProviderModelResponse): boolean {
  return model.modelType === 'embedding';
}

/** Answers through the chat API: chat and text models, and guard models (a judge is a chat call) */
export function isChatModel(model: AIProviderModelResponse): boolean {
  return model.modelType === 'chat' || model.modelType === 'text' || model.modelType === 'guard';
}

/**
 * What the guardrails may check with: a model of type guard, or a chat model an
 * administrator marked as available to them. Shared by the server and the pickers.
 */
export function isGuardModel(model: { modelType?: string; type?: string; capabilities?: unknown; guard?: boolean }): boolean {
  const type = model.modelType ?? model.type;
  if (type === 'guard') return true;
  if (model.guard === true) return true;
  const capabilities = model.capabilities as { guard?: unknown } | null | undefined;
  return capabilities?.guard === true;
}

/** Whether a base URL is OpenAI's own API, the one host that serves the moderations endpoint */
export function isOpenAIHost(baseUrl: string | null | undefined): boolean {
  try {
    return new URL(baseUrl ?? '').hostname.toLowerCase() === 'api.openai.com';
  } catch {
    return false;
  }
}

/**
 * Whether the guardrails may moderate on this provider: OpenAI's moderations endpoint comes
 * with the provider, no model to register. OpenAI itself offers it unless switched off; a
 * gateway in front of OpenAI offers it when the administrator says so. Shared by the
 * server and the pickers.
 */
export function offersModeration(provider: { connectionType?: string | null; baseUrl?: string | null; settings?: unknown }): boolean {
  if ((provider.connectionType ?? 'openai_compatible') !== 'openai_compatible') return false;
  const setting = (provider.settings as { offersModeration?: unknown } | null | undefined)?.offersModeration;
  if (typeof setting === 'boolean') return setting;
  return isOpenAIHost(provider.baseUrl);
}

export function requiresApiKey(provider: AIProviderResponse): boolean {
  return provider.authType === 'api_key';
}