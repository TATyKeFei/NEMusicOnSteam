import type { PlayerController, PlayerSnapshot } from "../player/player.ts";

export type SettingsSectionProps = {
  player: PlayerController;
  snapshot: PlayerSnapshot;
  setSnapshot: (snapshot: PlayerSnapshot) => void;
};
