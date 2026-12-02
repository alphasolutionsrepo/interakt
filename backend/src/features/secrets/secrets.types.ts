// src/features/secrets/secrets.types.ts

// Re-export validation types
export type {
  CreateSecretDTO,
  UpdateSecretDTO,
  ListSecretsQuery,
} from './secrets.validation';

// Re-export database types
export type {
  Secret,
  NewSecret,
} from '@/db/schema';

/** What updating a secret answers: its metadata, and, when it was just unmarked for demo use, the data sources that still use it */
export interface UpdateSecretResponse extends SecretMetadataResponse {
  dataSourcesStillUsing?: Array<{ id: string; name: string }>;
}

/**
 * Secret metadata — returned by list/get endpoints.
 * Never includes the actual secret value.
 */
export interface SecretMetadataResponse {
  id: string;
  name: string;
  description: string | null;
  /** Whether a role with secrets:use may attach this key to a data source */
  usableForDemos: boolean;
  createdAt: Date;
  updatedAt: Date;
}
