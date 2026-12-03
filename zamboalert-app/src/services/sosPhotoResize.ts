import { ImageManipulator, SaveFormat } from 'expo-image-manipulator';
import {
  SOS_PHOTO_STEPS,
  type SosPhotoStep,
  encodeUnderTarget,
  resizeFor,
} from './sosPhotoSizing';

export type PreparedSosPhoto = { uri: string; base64: string; mimeType: 'image/jpeg' };

async function encodeStep(uri: string, step: SosPhotoStep, alreadySmall: boolean) {
  // Large camera photos are downsampled while decoding, so the full-size
  // bitmap is never held in memory.
  const context = alreadySmall
    ? ImageManipulator.manipulate(uri)
    : ImageManipulator.manipulate(uri, { maxWidth: step.maxSide, maxHeight: step.maxSide });
  let image = await context.renderAsync();
  try {
    // Decoding may stop short of maxSide on some platforms; finish the job by
    // the longer side only, using the rendered size (no upscaling).
    const resize = resizeFor(image.width, image.height, step.maxSide);
    if (resize) {
      context.resize(resize);
      const resized = await context.renderAsync();
      image.release();
      image = resized;
    }
    const saved = await image.saveAsync({
      compress: step.compress,
      format: SaveFormat.JPEG,
      base64: true,
    });
    return { uri: saved.uri, base64: saved.base64 ?? '' };
  } finally {
    image.release();
    context.release();
  }
}

/**
 * Shrinks a camera photo so it stays under the backend's 3 MiB limit:
 * longest side at most 1600 px, JPEG 0.7, then smaller steps while the result
 * is over the 2.5 MiB target. If the last step is still over, it is returned
 * anyway (the server's 413 marks the upload as failed). Throws if the image
 * cannot be read or encoded.
 */
export async function prepareSosPhoto(uri: string, width?: number, height?: number): Promise<PreparedSosPhoto> {
  const alreadySmall = !!width && !!height && Math.max(width, height) <= SOS_PHOTO_STEPS[0].maxSide;
  const result = await encodeUnderTarget((step) => encodeStep(uri, step, alreadySmall));
  return { uri: result.uri, base64: result.base64, mimeType: 'image/jpeg' };
}
