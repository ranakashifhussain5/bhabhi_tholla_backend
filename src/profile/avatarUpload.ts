import { v2 as cloudinary } from 'cloudinary';
import type { UploadApiResponse } from 'cloudinary';
import type { PrismaClient } from '../generated/prisma/client.js';
import { ProfileError } from './errors.js';

export const MAX_AVATAR_BYTES = 2 * 1024 * 1024; // 2MB
const ALLOWED_MIME_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp']);

export interface CloudinaryCredentials {
  cloudName: string;
  apiKey: string;
  apiSecret: string;
}

let configured = false;

/**
 * Avatar upload is best-effort and optional - a deployment with no
 * Cloudinary credentials configured just can't accept uploads (preset
 * avatars still work). Call this once at startup; uploadAvatar checks
 * `isConfigured()` first rather than throwing when it's unset.
 */
export function initCloudinary(credentials: CloudinaryCredentials | null): void {
  configured = credentials !== null;
  if (credentials) {
    cloudinary.config({
      cloud_name: credentials.cloudName,
      api_key: credentials.apiKey,
      api_secret: credentials.apiSecret,
      secure: true,
    });
  }
}

export function isConfigured(): boolean {
  return configured;
}

function uploadBuffer(buffer: Buffer, userId: string): Promise<UploadApiResponse> {
  return new Promise((resolve, reject) => {
    const stream = cloudinary.uploader.upload_stream(
      {
        public_id: `avatars/${userId}`,
        overwrite: true,
        invalidate: true,
        resource_type: 'image',
      },
      (error, result) => {
        if (error || !result) reject(new Error(error?.message ?? 'cloudinary-upload-failed'));
        else resolve(result);
      },
    );
    stream.end(buffer);
  });
}

/**
 * Uploads a custom avatar image to Cloudinary and points the user's
 * avatarUrl at it, clearing any preset (the two are mutually exclusive).
 * Overwrites the same public_id on every re-upload (one image per user, no
 * history to clean up) - `invalidate: true` busts Cloudinary's CDN cache,
 * and the returned URL embeds a version segment that changes with it, so
 * clients never need their own cache-busting.
 */
export async function uploadAvatar(
  prisma: PrismaClient,
  userId: string,
  buffer: Buffer,
  mimeType: string,
): Promise<string> {
  if (!isConfigured()) throw new ProfileError('avatar-upload-not-configured');
  if (!ALLOWED_MIME_TYPES.has(mimeType)) throw new ProfileError('invalid-avatar-file');
  if (buffer.byteLength === 0 || buffer.byteLength > MAX_AVATAR_BYTES) throw new ProfileError('avatar-too-large');

  const result = await uploadBuffer(buffer, userId);

  const updateResult = await prisma.user.updateMany({
    where: { id: userId },
    data: { avatarUrl: result.secure_url, avatarPresetId: null },
  });
  if (updateResult.count === 0) throw new ProfileError('user-not-found');

  return result.secure_url;
}
