// src/features/auth/auth.repository.ts

import { eq, and } from 'drizzle-orm';

import { db } from '@/db/index';
import { roles } from '@/db/schema/roles.schema';
import { user } from '@/db/schema/users.schema';
import type { User, NewUser } from '@/db/schema/users.schema';
import { removeConnectionsOf } from '@/features/mcp-oauth/connections.service';
import { createLogger } from '@/shared/logger/logger';

export type UserWithRole = User & { role: { id: string; name: string; isBuiltIn: boolean } };

const logger = createLogger('auth-repository');

// ============================================================================
// CREATE OPERATIONS
// ============================================================================

/**
 * Create a new user
 */
export async function createUser(userData: NewUser): Promise<User> {
  try {
    const [newUser] = await db
      .insert(user)
      .values(userData)
      .returning();

    logger.info('Created user', {
      userId: newUser.id,
      email: newUser.email,
      roleId: newUser.roleId
    });

    return newUser;
  } catch (error) {
    logger.error('Failed to create user', error as Error, { email: userData.email });
    throw error;
  }
}

// ============================================================================
// READ OPERATIONS
// ============================================================================

/**
 * Get user by email
 */
export async function getUserByEmail(email: string): Promise<User | null> {
  try {
    const [foundUser] = await db
      .select()
      .from(user)
      .where(eq(user.email, email.toLowerCase()))
      .limit(1);

    return foundUser || null;
  } catch (error) {
    logger.error('Failed to get user by email', error as Error, { email });
    throw error;
  }
}

/**
 * Get user by ID
 */
export async function getUserById(id: string): Promise<User | null> {
  try {
    const [foundUser] = await db
      .select()
      .from(user)
      .where(eq(user.id, id))
      .limit(1);

    return foundUser || null;
  } catch (error) {
    logger.error('Failed to get user by ID', error as Error, { userId: id });
    throw error;
  }
}

/**
 * Get active user by email (for login)
 */
export async function getActiveUserByEmail(email: string): Promise<User | null> {
  try {
    const [foundUser] = await db
      .select()
      .from(user)
      .where(
        and(
          eq(user.email, email.toLowerCase()),
          eq(user.isActive, true)
        )
      )
      .limit(1);

    return foundUser || null;
  } catch (error) {
    logger.error('Failed to get active user by email', error as Error, { email });
    throw error;
  }
}

/**
 * List all users (admin only)
 */
export async function listUsers(): Promise<UserWithRole[]> {
  try {
    const rows = await db
      .select({ user, role: { id: roles.id, name: roles.name, isBuiltIn: roles.isBuiltIn } })
      .from(user)
      .innerJoin(roles, eq(user.roleId, roles.id))
      .orderBy(user.createdAt);
    const users = rows.map((r) => ({ ...r.user, role: r.role }));

    logger.debug('Listed all users', { count: users.length });

    return users;
  } catch (error) {
    logger.error('Failed to list users', error as Error);
    throw error;
  }
}

/**
 * Check if email exists
 */
export async function emailExists(email: string): Promise<boolean> {
  try {
    const [existingUser] = await db
      .select({ id: user.id })
      .from(user)
      .where(eq(user.email, email.toLowerCase()))
      .limit(1);

    return !!existingUser;
  } catch (error) {
    logger.error('Failed to check email existence', error as Error, { email });
    throw error;
  }
}

// ============================================================================
// UPDATE OPERATIONS
// ============================================================================

/**
 * Update user password. The person's AI app connections are removed in the same transaction: a
 * changed password means the sign-ins made with the old one (and anything holding them) are over.
 * This is the only place a password is written for an existing user.
 */
export async function updateUserPassword(
  id: string,
  hashedPassword: string
): Promise<void> {
  try {
    await db.transaction(async (tx) => {
      await tx
        .update(user)
        .set({
          password: hashedPassword,
          updatedAt: new Date(),
        })
        .where(eq(user.id, id));
      await removeConnectionsOf(tx, id);
    });

    logger.info('Updated user password', { userId: id });
  } catch (error) {
    logger.error('Failed to update user password', error as Error, { userId: id });
    throw error;
  }
}

// ============================================================================
// DELETE OPERATIONS
// ============================================================================

/**
 * Delete user (hard delete - use with caution)
 */
export async function deleteUser(id: string): Promise<void> {
  try {
    // Their AI app connections go in the same transaction: grants and tokens must not outlive the person
    await db.transaction(async (tx) => {
      await removeConnectionsOf(tx, id);
      await tx.delete(user).where(eq(user.id, id));
    });

    logger.warn('Deleted user (hard delete)', { userId: id });
  } catch (error) {
    logger.error('Failed to delete user', error as Error, { userId: id });
    throw error;
  }
}