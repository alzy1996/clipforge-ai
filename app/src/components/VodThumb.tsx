/**
 * A recording's picture in a 96×54 tile (docs/03 S1 "Thumbnail 96×54"): the engine's poster
 * (vod.add / vod.list `thumb_path`). The film icon shows when there is none or it fails to load.
 */
import { Film } from "lucide-react";
import { useEffect, useState } from "react";
import { engine } from "../engine";
import { Icon } from "./ui";

export function VodThumb({ path }: { path: string | null | undefined }) {
  const [failed, setFailed] = useState(false);
  useEffect(() => setFailed(false), [path]);
  const src = path && !failed ? engine().transport.mediaUrl(path) : null;
  return (
    <div className="tile">
      {src ? (
        <img src={src} alt="" loading="lazy" draggable={false} onError={() => setFailed(true)} />
      ) : (
        <Icon as={Film} size={22} />
      )}
    </div>
  );
}
