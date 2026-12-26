// `npm run scan:image`: builds our image and fails on known holes in it.
import { buildImage, scanImage } from "./lib/image.ts";

buildImage("uplifta/app:scan");
scanImage("uplifta/app:scan");
