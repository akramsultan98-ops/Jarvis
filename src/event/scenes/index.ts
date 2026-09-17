import { GenesisScene } from "./genesis";
import { GlobeScene } from "./globe";
import { LightCanvasScene } from "./lightCanvas";
import { ShowcaseScene } from "./showcase";
import type { Scene } from "./types";

export type { Scene, SceneCaption, SceneTheme } from "./types";

/** The scene playlist for Event Experience Mode. Add new scenes here. */
export function createScenes(): Scene[] {
  return [new GenesisScene(), new ShowcaseScene(), new GlobeScene(), new LightCanvasScene()];
}
