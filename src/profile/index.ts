export { PRESET_AVATAR_COUNT, setAvatarPreset } from './avatarPresets.js';
export { initCloudinary, isConfigured as isAvatarUploadConfigured, MAX_AVATAR_BYTES, uploadAvatar } from './avatarUpload.js';
export type { CloudinaryCredentials } from './avatarUpload.js';
export {
  assignAutoName,
  autoNameFor,
  displayNameOf,
  isNameTakenError,
  NAME_MAX_LENGTH,
  NAME_MIN_LENGTH,
  nameFields,
  nameKeyOf,
  normalizeName,
  validateName,
} from './displayName.js';
export { changeEmail } from './email.js';
export { ProfileError } from './errors.js';
export { setName } from './name.js';
