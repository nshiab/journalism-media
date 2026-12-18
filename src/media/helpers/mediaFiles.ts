import { glob, lstat, realpath } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";

function contains(parent: string, child: string) {
  const path = relative(parent, child);
  return !isAbsolute(path) && path !== ".." && !path.startsWith(".." + sep);
}

export async function fileInfo(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  }
}

// Resolve aliases in the existing prefix even when the destination is new.
async function canonical(path: string): Promise<string> {
  if (await fileInfo(path)) return realpath(path);
  return join(await canonical(dirname(path)), basename(path));
}

function mediaType(path: string) {
  switch (extname(path).toLowerCase()) {
    case ".mp4":
      return "video";
    case ".mp3":
    case ".wav":
      return "audio";
    case ".png":
    case ".jpg":
    case ".jpeg":
    case ".webp":
      return "image";
    case ".pdf":
      return "pdf";
    case ".md":
    case ".txt":
      return "text";
  }
}

export type MediaFile = {
  source: string;
  name: string;
  type: "audio" | "video" | "pdf" | "text" | "image";
};

export default async function mediaFiles(source: string | string[], output: string) {
  if (!output.trim()) throw new Error("Provide an output directory.");
  const existing = await fileInfo(resolve(output));
  if (existing && !existing.isDirectory())
    throw new Error("Output must be a directory, not a file or symlink.");
  const destination = await canonical(resolve(output));

  const files = new Map<string, MediaFile>();
  const names = new Set<string>();
  function add(path: string, root: string) {
    const type = mediaType(path);
    if (!type || files.has(path)) return;
    const name = relative(root, path);
    if (!contains(root, path) || names.has(name.toLowerCase()))
      throw new Error(`Conflicting output path for ${path}.`);
    files.set(path, { source: path, name, type });
    names.add(name.toLowerCase());
  }

  for (const input of [source].flat()) {
    if (!input.trim()) throw new Error("Provide a source path.");
    const path = resolve(input);
    const entry = await fileInfo(path);
    if (entry?.isFile()) {
      const file = await realpath(path);
      if (contains(destination, file)) throw new Error("Output cannot contain a source file.");
      if (!mediaType(file)) throw new Error(`Unsupported media file: ${input}`);
      add(file, dirname(file));
      continue;
    }
    const wildcard = path.indexOf("*");
    if (!entry?.isDirectory() && (entry || wildcard === -1))
      throw new Error(`Invalid source: ${input}`);
    const prefix = entry ? path : path.slice(0, path.lastIndexOf(sep, wildcard) + 1);
    const root = await realpath(prefix);
    if (contains(destination, root)) throw new Error("Output cannot contain the source directory.");
    const pattern = entry ? "**/*" : relative(prefix, path);
    for await (const match of glob(pattern, {
      cwd: root,
      withFileTypes: true,
      exclude: (item) => join(item.parentPath, item.name) === destination,
    })) {
      if (!match.isFile()) continue;
      const file = join(match.parentPath, match.name);
      if (!contains(destination, file)) add(file, root);
    }
  }
  if (!files.size) throw new Error("No supported media files found.");
  // Each source owns a folder. Another source cannot put its outputs inside it.
  for (const name of names) {
    for (let parent = dirname(name); parent !== "."; parent = dirname(parent)) {
      if (names.has(parent)) throw new Error(`Conflicting output paths for ${parent} and ${name}.`);
    }
  }
  return {
    destination,
    files: [...files.values()].sort((a, b) => a.source.localeCompare(b.source)),
  };
}
