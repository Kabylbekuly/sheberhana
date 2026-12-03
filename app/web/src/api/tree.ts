import { ProjectTreeSchema, TreeFileDetailSchema } from "@sheberhana/shared";
import type { ProjectTree, TreeFileDetail } from "@sheberhana/shared";
import { enc, P, request } from "./client.ts";

// --- дерево файлов проекта со слоями (SPR-40)

export const getProjectTree = (pid: number): Promise<ProjectTree> =>
  request(ProjectTreeSchema, "GET", `${P(pid)}/tree`);

export const getProjectTreeFile = (pid: number, path: string): Promise<TreeFileDetail> =>
  request(TreeFileDetailSchema, "GET", `${P(pid)}/tree/file?path=${enc(path)}`);

export const treeKeys = {
  projectTree: (pid: number) => ["projects", pid, "tree"] as const,
  projectTreeFile: (pid: number, path: string) => ["projects", pid, "tree", "file", path] as const,
};
