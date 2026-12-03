export type BoardErrorCode = "not_found" | "conflict" | "bad_request" | "forbidden";

export class BoardError extends Error {
  code: BoardErrorCode;

  constructor(code: BoardErrorCode, message: string) {
    super(message);
    this.name = "BoardError";
    this.code = code;
  }
}
