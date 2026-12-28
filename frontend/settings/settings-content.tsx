import { GameProfileSettings } from "./settings-game-profiles.tsx";
import { useEffect, useState } from "react";
import type { PlayerController, PlayerSnapshot } from "../player/player.ts";
import { PlaybackSettings } from "./settings-playback.tsx";
import { DownloadSettings } from "./settings-download.tsx";
import { AppearanceSettings } from "./settings-appearance.tsx";
import { NotificationSettings } from "./settings-notifications.tsx";
import { DiagnosticsSettings } from "./settings-diagnostics.tsx";
import { AdvancedSettings } from "./settings-advanced.tsx";

export function SettingsContent({ player }: { player: PlayerController }) {
  const [snapshot, setSnapshot] = useState<PlayerSnapshot>(() => player.snapshot());
  const [appearanceOpen, setAppearanceOpen] = useState(false);
  useEffect(() => player.subscribe(setSnapshot), [player]);
  return (
    <div className="nemusic-settings-content" style={{ flex: "1 1 0", height: "100%", minHeight: 0, overflowX: "hidden", overflowY: "auto", scrollbarGutter: "stable", paddingRight: 12, boxSizing: "border-box" }}>
      <details open style={{ marginBottom: 14 }}>
        <summary style={{ padding: "12px 0", cursor: "pointer", fontSize: 17 }}>播放与音频</summary>
        <PlaybackSettings player={player} snapshot={snapshot} setSnapshot={setSnapshot} />
      </details>
      <details style={{ marginBottom: 14 }}>
        <summary style={{ padding: "12px 0", cursor: "pointer", fontSize: 17 }}>游戏配置</summary>
        <GameProfileSettings player={player} snapshot={snapshot} />
      </details>
      <details style={{ marginBottom: 14 }}>
        <summary style={{ padding: "12px 0", cursor: "pointer", fontSize: 17 }}>下载管理</summary>
        <DownloadSettings player={player} snapshot={snapshot} setSnapshot={setSnapshot} />
      </details>
      <details style={{ marginBottom: 14 }} onToggle={event => setAppearanceOpen(event.currentTarget.open)}>
        <summary style={{ padding: "12px 0", cursor: "pointer", fontSize: 17 }}>界面与启动</summary>
        <AppearanceSettings player={player} snapshot={snapshot} setSnapshot={setSnapshot} open={appearanceOpen} />
      </details>
      <details style={{ marginBottom: 14 }}>
        <summary style={{ padding: "12px 0", cursor: "pointer", fontSize: 17 }}>通知</summary>
        <NotificationSettings player={player} snapshot={snapshot} setSnapshot={setSnapshot} />
      </details>
      <details style={{ marginBottom: 14 }}>
        <summary style={{ padding: "12px 0", cursor: "pointer", fontSize: 17 }}>诊断与工具</summary>
        <DiagnosticsSettings player={player} snapshot={snapshot} setSnapshot={setSnapshot} />
      </details>
      <details style={{ marginBottom: 14 }}>
        <summary style={{ padding: "12px 0", cursor: "pointer", fontSize: 17 }}>高级：网络与一起听身份</summary>
        <AdvancedSettings player={player} snapshot={snapshot} setSnapshot={setSnapshot} />
      </details>
    </div>
  );
}
