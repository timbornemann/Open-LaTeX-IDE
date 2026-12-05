import { parentDirectory } from "./explorerPaths";

export const maxFigureImageBytes = 32 * 1024 * 1024;

export function isFigureImageName(name: string) {
  return /\.(?:png|jpe?g|pdf)$/i.test(name);
}

export function figureGraphicsPath(image: string, mainDocument: string | null) {
  const directory = parentDirectory(mainDocument ?? "");
  const base = directory ? directory.split("/") : [];
  const target = image.split("/");
  let shared = 0;
  while (shared < base.length && base[shared] === target[shared]) shared++;
  return [...base.slice(shared).map(() => ".."), ...target.slice(shared)].join("/");
}

export function figureImageBase64(buffer: ArrayBuffer) {
  const bytes = new Uint8Array(buffer);
  const characters: string[] = [];
  for (let offset = 0; offset < bytes.length; offset += 8192)
    characters.push(String.fromCharCode(...bytes.subarray(offset, offset + 8192)));
  return btoa(characters.join(""));
}
