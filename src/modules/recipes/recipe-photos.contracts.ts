import { z } from 'zod';
import { htmlFree } from '../../lib/safeText.js';
import { RECIPE_PHOTO_CONTENT_TYPES, type RecipePhotoContentType } from '../../lib/storage.js';
import { uploadPolicy } from '../../lib/uploadPolicy.js';

export const recipePhotoIdParamsSchema = z.object({
  id: z.string().uuid(),
  photoId: z.string().uuid(),
});

export const recipePhotoPresignSchema = z.object({
  photoId: z.string().uuid(),
  contentType: z.string().trim().min(1).max(120),
  byteSize: z.number().int().min(0),
  originalFilename: htmlFree(z.string().trim().max(255)).nullable().optional(),
}).strict();

export type RecipePhotoPresignInput = z.infer<typeof recipePhotoPresignSchema>;

export const recipeGalleryPatchSchema = z.object({
  addPhotoIds: z.array(z.string().uuid()).max(uploadPolicy.maxFiles).default([]),
  removePhotoIds: z.array(z.string().uuid()).max(uploadPolicy.maxFiles).default([]),
  previewPhotoId: z.string().uuid().nullable().optional(),
}).strict();

export type RecipeGalleryPatchInput = z.infer<typeof recipeGalleryPatchSchema>;

export interface RecipePhotoDto {
  id: string;
  contentType: 'image/webp';
  width: number;
  height: number;
  byteSize: number;
  position: number;
  createdAt: string;
}

export interface PresignedRecipePhotoDto {
  photoId: string;
  status: 'uploading' | 'ready' | 'committed';
  uploadUrl?: string;
  method?: 'PUT';
  expiresIn?: number;
  contentType?: 'image/webp';
  width?: number;
  height?: number;
  byteSize?: number;
}

export interface StagedRecipePhotoDto {
  photoId: string;
  status: 'ready' | 'committed';
  contentType: 'image/webp';
  width: number;
  height: number;
  byteSize: number;
}

export function isRecipePhotoContentType(value: string): value is RecipePhotoContentType {
  return (RECIPE_PHOTO_CONTENT_TYPES as readonly string[]).includes(value);
}
