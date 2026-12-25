import { invoke } from "@tauri-apps/api/core";

/** Keep the pictures a tool returned (base64) as files, and give their paths. One
 *  that can't be kept is left out: the agent saw it either way. */
export async function keepPictures(list: string[]): Promise<string[]> {
  const paths = await Promise.all(list.map((data) =>
    invoke<string>("keep_picture", { data }).catch((e) => (console.warn("couldn't keep a picture", e), null)),
  ));
  return paths.filter((p) => p !== null);
}
