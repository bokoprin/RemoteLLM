import { useCallback, useEffect, useRef, useState } from 'react';
import type { ImageAttachment } from '../types';

const ALLOWED_IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const MAX_IMAGE_BYTES = 6_000_000;
const MAX_IMAGES = 4;

function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result ?? '');
      const comma = result.indexOf(',');
      resolve(comma >= 0 ? result.slice(comma + 1) : result);
    };
    reader.onerror = () => reject(new Error('画像の読み込みに失敗しました。'));
    reader.readAsDataURL(file);
  });
}

export function useImageAttachments(showNotice: (msg: string) => void) {
  const [images, setImages] = useState<ImageAttachment[]>([]);
  const imagesRef = useRef<ImageAttachment[]>(images);
  imagesRef.current = images;

  useEffect(() => () => {
    for (const img of imagesRef.current) URL.revokeObjectURL(img.previewUrl);
  }, []);

  const clearImages = useCallback(() => {
    setImages(prev => {
      for (const img of prev) URL.revokeObjectURL(img.previewUrl);
      return prev.length ? [] : prev;
    });
  }, []);

  const addImages = useCallback(
    async (files: FileList | File[]) => {
      for (const file of Array.from(files)) {
        if (!ALLOWED_IMAGE_TYPES.has(file.type)) {
          showNotice('PNG / JPEG / WebP / GIF 画像のみ添付できます。');
          continue;
        }
        if (file.size > MAX_IMAGE_BYTES) {
          showNotice('1 枚あたり 6 MB 以下の画像を選択してください。');
          continue;
        }
        try {
          const data = await readFileAsBase64(file);
          const previewUrl = URL.createObjectURL(file);
          setImages(prev => {
            if (prev.length >= MAX_IMAGES) {
              URL.revokeObjectURL(previewUrl);
              showNotice('画像は一度に 4 枚まで添付できます。');
              return prev;
            }
            return [
              ...prev,
              {
                id: crypto.randomUUID(),
                name: file.name || 'image.png',
                mimeType: file.type,
                data,
                previewUrl,
              },
            ];
          });
        } catch (err) {
          showNotice(err instanceof Error ? err.message : '画像の読み込みに失敗しました。');
        }
      }
    },
    [showNotice],
  );

  const removeImage = useCallback((id: string) => {
    setImages(prev => {
      const target = prev.find(i => i.id === id);
      if (target) URL.revokeObjectURL(target.previewUrl);
      return prev.filter(i => i.id !== id);
    });
  }, []);

  return { images, addImages, removeImage, clearImages };
}
