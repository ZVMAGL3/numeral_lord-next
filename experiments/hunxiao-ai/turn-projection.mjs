import { createRoamerSimulation, OutsideModel } from "../../packages/game-core/src/index.ts";
import { PositionSpace } from "./kernel-position.ts";

export { OutsideModel };
const standard = new PositionSpace();

export function studyModel(space, state) {
  if (space.env.fingerprint !== standard.env.fingerprint || !standard.accepts(state)) {
    throw new OutsideModel("Unsupported root");
  }
  return createRoamerSimulation(state, standard.initial.settings.modRuleSet);
}
