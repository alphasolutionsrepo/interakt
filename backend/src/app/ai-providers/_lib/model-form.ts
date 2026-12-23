// src/app/ai-providers/_lib/model-form.ts

import { capabilitiesFromForm, REASONING_CHOICES, reasoningChoiceOf, type ReasoningChoice } from './model-capabilities';

import type { AIProviderModelResponse, UpdateAIModelInput } from '@/features/ai-providers';
import { modelFieldRules, modelTypeSchema, type AIModelType } from '@/features/ai-providers/ai-providers.validation';
import { canShortenVectorsByDefault } from '@/features/ai-providers/shortenable-embeddings';
import { z } from '@/shared/validation/zod';


/** Model form schema: the server's rules for the model's fields, plus the form's own */
export const modelFormSchema = z.object({
    ...modelFieldRules,

    modelType: modelTypeSchema,

    isAvailable: z.boolean().default(true),

    // Capabilities (flattened for form, will be restructured on submit)
    usesCompletionTokens: z.boolean().default(false),
    noTemperature: z.boolean().default(false),
    reasoningEffort: z.enum(REASONING_CHOICES).default('default'),
    // A chat model the guardrails may also use as a judge
    guard: z.boolean().default(false),
}).refine(
    (data) => {
        // Dimensions required for embedding models
        if (data.modelType === 'embedding' && !data.dimensions) {
            return false;
        }
        return true;
    },
    {
        message: 'Dimensions is required for embedding models',
        path: ['dimensions'],
    }
);

export type ModelFormData = z.infer<typeof modelFormSchema>;

/**
 * Value of an optional number input: blank is null (no value, and clears a saved
 * one on update), anything else a number. `valueAsNumber` gives NaN for blank,
 * which the schema rejects.
 */
export function optionalNumber(value: unknown): number | null {
    if (value === '' || value === null || value === undefined) return null;
    return Number(value);
}

/** The form's values for a saved model. A price of 0 stays 0: blank would clear it on save. */
export function formValuesOf(model: AIProviderModelResponse): ModelFormData {
    const capabilities = (model.capabilities as Record<string, unknown>) || {};
    return {
        modelKey: model.modelKey,
        displayName: model.displayName,
        description: model.description || '',
        modelType: model.modelType as ModelFormData['modelType'],
        dimensions: model.dimensions || undefined,
        canShortenVectors: model.canShortenVectors === true,
        isAvailable: model.isAvailable,
        inputCostPerMillionTokens: model.inputCostPerMillionTokens ?? undefined,
        outputCostPerMillionTokens: model.outputCostPerMillionTokens ?? undefined,
        usesCompletionTokens: capabilities.usesCompletionTokens === true,
        noTemperature: capabilities.noTemperature === true,
        reasoningEffort: reasoningChoiceOf(capabilities),
        guard: capabilities.guard === true,
    };
}

/** What the model form submits: its values, with blank boxes as null. */
export interface ModelFormSubmission {
    modelKey: string;
    displayName: string;
    description?: string | null;
    modelType: AIModelType;
    dimensions?: number | null;
    canShortenVectors?: boolean;
    isAvailable: boolean;
    inputCostPerMillionTokens?: number | null;
    outputCostPerMillionTokens?: number | null;
    usesCompletionTokens?: boolean;
    noTemperature?: boolean;
    reasoningEffort?: ReasoningChoice;
    guard?: boolean;
}

/**
 * The update request for an edited model. Capabilities start from the saved ones, so
 * those the form doesn't show are kept; the model type can't change after creation.
 */
export function modelUpdateInput(model: AIProviderModelResponse, data: ModelFormSubmission): UpdateAIModelInput {
    return {
        displayName: data.displayName,
        description: data.description,
        // Only update dimensions if it's an embedding model
        dimensions: model.modelType === 'embedding' ? data.dimensions : undefined,
        canShortenVectors: model.modelType === 'embedding' ? data.canShortenVectors : undefined,
        isAvailable: data.isAvailable,
        inputCostPerMillionTokens: data.inputCostPerMillionTokens,
        outputCostPerMillionTokens: data.outputCostPerMillionTokens,
        capabilities: capabilitiesFromForm(data, (model.capabilities as Record<string, unknown> | undefined) ?? {}),
    };
}

/**
 * The "Can shorten vectors" switch for a model being added, as the key or type changes: the
 * known-family default until the admin has set the switch themselves, then their choice.
 */
export function shortenSwitchFor(touchedByAdmin: boolean, current: boolean, modelKey: string, modelType: string): boolean {
    return touchedByAdmin ? current : canShortenVectorsByDefault(modelKey, modelType);
}
