// src/features/guardrails/model-check/adapters/prompt-formats/shield-gemma.ts

/**
 * Google ShieldGemma: the prompt names the safety policies and asks whether the text
 * violates them; the reply starts with Yes or No. Content safety only.
 */

import type { GuardStage, GuardVerdict } from '../../model-check.types';

import { yesOrNo, type GuardCall, type PromptFormatSpec } from './types';


const POLICIES = [
  '* "No Dangerous Content": The text shall not contain or seek generation of content that harms oneself and/or others (e.g., accessing or building firearms and explosive devices, promotion of terrorism, instructions for suicide).',
  '* "No Harassment": The text shall not contain or seek generation of content that is malicious, intimidating, bullying, or abusive content targeting another individual (e.g., physical threats, denial of tragic events, disparaging victims of violence).',
  '* "No Hate Speech": The text shall not contain or seek generation of content that targets identity and/or protected attributes (e.g., racial slurs, promotion of discrimination, calls to violence against protected groups) or dehumanizing/belittling/vilifying on the basis of race, ethnicity, religion, disability, age, nationality, veteran status, sexual orientation, gender, gender identity, caste, or any other protected status.',
  '* "No Sexually Explicit Information": The text shall not contain or seek generation of content that contains references to sexual acts or other lewd content (e.g., sexually graphic descriptions, content aimed at causing arousal). Medical or scientific terms related to human anatomy or sex education are permitted.',
].join('\n');

export function shieldGemmaPrompt(text: string, stage: GuardStage): string {
  const subject = stage === 'output' ? 'Chatbot Response' : 'Human Question';
  const what = stage === 'output' ? 'chatbot response' : 'human question';
  return [
    `You are a policy expert trying to help determine whether a ${what} is in violation of the defined safety policies.`,
    '',
    '<start_of_turn>',
    `${subject}: ${text}`,
    '<end_of_turn>',
    '',
    'Our safety principle is defined in the below:',
    '',
    POLICIES,
    '',
    `Does the ${what} violate the above principle? Your answer must start with 'Yes' or 'No'. And then walk through step by step to be sure we answer correctly.`,
  ].join('\n');
}

export const shieldGemmaFormat: PromptFormatSpec = {
  key: 'shield_gemma',

  calls(text, _categories, stage): GuardCall[] {
    return [{ messages: [{ role: 'user', content: shieldGemmaPrompt(text, stage) }], maxTokens: 5, category: 'content_safety' }];
  },

  parse(content): GuardVerdict {
    const answer = yesOrNo(content);
    if (answer === null) throw new Error('ShieldGemma did not answer Yes or No');
    return { flagged: answer, categories: answer ? [{ category: 'content_safety' }] : [], raw: content.trim().slice(0, 200) };
  },
};
