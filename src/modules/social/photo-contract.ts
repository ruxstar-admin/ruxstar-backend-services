import { Type } from "typebox";
import { Strict } from "../../contracts/common.js";

const PhotoFile = Strict({
  url: Type.String(),
  width: Type.Integer(),
  height: Type.Integer(),
});

export const Photo = Strict({
  ...PhotoFile.properties,
  smaller: Type.Array(PhotoFile, {
    description: "Narrower copies of the same photo, narrowest first, for grids and small screens. Empty for photos posted before they existed.",
  }),
});
