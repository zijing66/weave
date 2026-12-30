import { API_BASE, type UploadFile } from '@/lib/api';
import { uploadDownloadUrl } from '@/lib/file-download';
import { ImageLightbox, LightboxBackPop } from './conv-widgets';

/** 大图（缩略图点击）：滚轮/双指缩放 + 拖拽平移 + 重置按钮（ImageLightbox）；
 *  点空白/关钮即收；拖角/菜单同在 z-60 之上，别被压住。 */
export function ConvLightbox({ file, onClose }: { file: UploadFile | null; onClose: () => void }) {
  if (!file) return null;
  return (
    <>
      <ImageLightbox
        src={`${API_BASE}/images/${file.id}`}
        alt={file.name}
        download={{ url: uploadDownloadUrl(file.id), name: file.name }}
        onClose={onClose}
      />
      {/* 大图也是一层：返回键先收它（z-70 在一切之上，后挂的先退） */}
      <LightboxBackPop open onClose={onClose} />
    </>
  );
}
