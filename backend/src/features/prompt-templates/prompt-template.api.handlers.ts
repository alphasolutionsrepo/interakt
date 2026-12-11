// src/features/prompt-templates/prompt-template.api.handlers.ts

import { NextRequest } from 'next/server';

import { getPromptResults } from './prompt-template.results.service';
import * as service from './prompt-template.service';
import {
  listTemplatesQuerySchema,
  createVersionSchema,
  rollbackSchema,
  resultsQuerySchema,
  setExperienceOverrideSchema,
  removeExperienceOverrideParamsSchema,
} from './prompt-template.validation';

import { checkAccess, SIGNED_IN } from '@/features/access/route-guard';
import { apiResponse } from '@/shared/api/response';
import { createLogger } from '@/shared/logger/logger';
import { getCurrentUserId } from '@/shared/utils/auth-utils';
import { isUuidShape } from '@/shared/utils/uuid';

const logger = createLogger('prompt-template-handlers');

const INVALID_ID = "That ID isn't valid.";

// ============================================================================
// LIST TEMPLATES
// ============================================================================

export async function handleListTemplates(request: NextRequest) {
  try {
    const userId = await getCurrentUserId();
    if (!userId) return apiResponse.unauthorized();

    const searchParams = Object.fromEntries(request.nextUrl.searchParams);
    const validation = listTemplatesQuerySchema.safeParse(searchParams);
    if (!validation.success) {
      return apiResponse.validationError(validation.error);
    }

    const { step } = validation.data;
    const templates = step
      ? await service.listTemplatesByStep(step)
      : await service.listTemplates();

    return apiResponse.success(templates);
  } catch (error) {
    const err = error as Error;
    return apiResponse.error(err, undefined, { operation: 'listTemplates' });
  }
}

// ============================================================================
// GET TEMPLATE BY ID
// ============================================================================

export async function handleGetTemplate(
  _request: NextRequest,
  context: { params: Promise<{ id: string }> },
) {
  try {
    const userId = await getCurrentUserId();
    if (!userId) return apiResponse.unauthorized();

    const { id } = await context.params;
    const template = await service.getTemplateById(id);
    if (!template) {
      return apiResponse.notFound('Template not found');
    }

    return apiResponse.success(template);
  } catch (error) {
    const err = error as Error;
    return apiResponse.error(err, undefined, { operation: 'getTemplate' });
  }
}

// ============================================================================
// GET SYSTEM DEFAULTS (one per step)
// ============================================================================

export async function handleGetSystemDefaults() {
  try {
    const userId = await getCurrentUserId();
    if (!userId) return apiResponse.unauthorized();

    const defaults = await service.getSystemDefaults();
    return apiResponse.success(defaults);
  } catch (error) {
    const err = error as Error;
    return apiResponse.error(err, undefined, { operation: 'getPromptSystemDefaults' });
  }
}

// ============================================================================
// GET VERSION HISTORY
// ============================================================================

export async function handleGetVersionHistory(
  _request: NextRequest,
  context: { params: Promise<{ id: string }> },
) {
  try {
    const userId = await getCurrentUserId();
    if (!userId) return apiResponse.unauthorized();

    const { id } = await context.params;
    const template = await service.getTemplateById(id);
    if (!template) {
      return apiResponse.notFound('Template not found');
    }

    const history = await service.getVersionHistory(id);
    return apiResponse.success(history);
  } catch (error) {
    const err = error as Error;
    return apiResponse.error(err, undefined, { operation: 'getVersionHistory' });
  }
}

// ============================================================================
// RESULTS BY VERSION
// ============================================================================

export async function handleGetResults(
  request: NextRequest,
  context: { params: Promise<{ id: string }> },
) {
  try {
    const [userId, { id }] = await Promise.all([getCurrentUserId(), context.params]);
    if (!userId) return apiResponse.unauthorized();
    if (!isUuidShape(id)) return apiResponse.notFound('Template not found');

    const validation = resultsQuerySchema.safeParse(Object.fromEntries(request.nextUrl.searchParams));
    if (!validation.success) return apiResponse.validationError(validation.error);

    const results = await getPromptResults(id, validation.data);
    if (!results) return apiResponse.notFound('Template not found');
    return apiResponse.success(results);
  } catch (error) {
    const err = error as Error;
    return apiResponse.error(err, undefined, { operation: 'getPromptResults' });
  }
}

// ============================================================================
// CREATE NEW VERSION
// ============================================================================

export async function handleCreateVersion(request: NextRequest) {
  try {
    const userId = await getCurrentUserId();
    if (!userId) return apiResponse.unauthorized();

    const body = await request.json();
    const validation = createVersionSchema.safeParse(body);
    if (!validation.success) {
      return apiResponse.validationError(validation.error);
    }

    const { parentId, content, label, makeDefault } = validation.data;
    // Saving is for anyone who may edit prompts; making a version live is the Admin's (the
    // service refuses it otherwise). The route gate has already read this request's access.
    const { access } = await checkAccess(SIGNED_IN);
    const template = await service.createVersion({
      parentId,
      content,
      label,
      createdBy: userId,
      makeDefault,
      isAdmin: access?.isAdmin ?? false,
    });

    return apiResponse.success(template, 201);
  } catch (error) {
    return apiResponse.error(error, undefined, { operation: 'createVersion' });
  }
}

// ============================================================================
// ROLLBACK SYSTEM DEFAULT
// ============================================================================

export async function handleRollback(
  request: NextRequest,
  context: { params: Promise<{ id: string }> },
) {
  try {
    const userId = await getCurrentUserId();
    if (!userId) return apiResponse.unauthorized();

    const { id } = await context.params;
    const body = await request.json();
    const validation = rollbackSchema.safeParse(body);
    if (!validation.success) {
      return apiResponse.validationError(validation.error);
    }

    // Verify the target belongs to the same step lineage
    const current = await service.getTemplateById(id);
    if (!current) {
      return apiResponse.notFound('Template not found');
    }

    const target = await service.getTemplateById(validation.data.targetVersionId);
    if (!target) {
      return apiResponse.notFound('Target version not found');
    }

    if (current.step !== target.step) {
      return apiResponse.badRequest('Target version must belong to the same step');
    }

    const result = await service.rollbackSystemDefault(validation.data.targetVersionId, userId);

    return apiResponse.success(result);
  } catch (error) {
    return apiResponse.error(error, undefined, { operation: 'rollback' });
  }
}

// ============================================================================
// EXPERIENCE OVERRIDES — LIST
// ============================================================================

export async function handleListExperienceOverrides(
  _request: NextRequest,
  context: { params: Promise<{ id: string }> },
) {
  try {
    const userId = await getCurrentUserId();
    if (!userId) return apiResponse.unauthorized();

    const { id: experienceId } = await context.params;
    if (!isUuidShape(experienceId)) return apiResponse.badRequest(INVALID_ID);
    const overrides = await service.getExperienceOverrides(experienceId);
    return apiResponse.success(overrides);
  } catch (error) {
    const err = error as Error;
    return apiResponse.error(err, undefined, { operation: 'listExperienceOverridesPrompt' });
  }
}

// ============================================================================
// EXPERIENCE OVERRIDES — SET
// ============================================================================

export async function handleSetExperienceOverride(
  request: NextRequest,
  context: { params: Promise<{ id: string }> },
) {
  try {
    const userId = await getCurrentUserId();
    if (!userId) return apiResponse.unauthorized();

    const { id: experienceId } = await context.params;
    if (!isUuidShape(experienceId)) return apiResponse.badRequest(INVALID_ID);
    const body = await request.json();
    const validation = setExperienceOverrideSchema.safeParse(body);
    if (!validation.success) {
      return apiResponse.validationError(validation.error);
    }

    const { step, templateId } = validation.data;
    const result = await service.setExperienceOverride(
      experienceId,
      step,
      templateId,
      userId,
    );

    logger.info('Experience override set via API', {
      experienceId,
      step,
      templateId,
      userId,
    });

    return apiResponse.success(result);
  } catch (error) {
    return apiResponse.error(error, undefined, { operation: 'setExperienceOverridePrompt' });
  }
}

// ============================================================================
// EXPERIENCE OVERRIDES — REMOVE
// ============================================================================

export async function handleRemoveExperienceOverride(
  _request: NextRequest,
  context: { params: Promise<{ id: string; step: string }> },
) {
  try {
    const userId = await getCurrentUserId();
    if (!userId) return apiResponse.unauthorized();

    const { id: experienceId, step } = await context.params;
    if (!isUuidShape(experienceId)) return apiResponse.badRequest(INVALID_ID);
    const validation = removeExperienceOverrideParamsSchema.safeParse({ step });
    if (!validation.success) {
      return apiResponse.validationError(validation.error);
    }

    await service.removeExperienceOverride(experienceId, validation.data.step);

    logger.info('Experience override removed via API', {
      experienceId,
      step: validation.data.step,
      userId,
    });

    return apiResponse.success({ deleted: true });
  } catch (error) {
    const err = error as Error;
    return apiResponse.error(err, undefined, { operation: 'removeExperienceOverride' });
  }
}
