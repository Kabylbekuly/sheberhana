import { LinkedMarkdown, type LinkedMarkdownProps } from "../../../markdown/LinkedMarkdown.tsx";

export type KbMarkdownProps = LinkedMarkdownProps;

/** Markdown страницы базы знаний: `[[ссылки]]` на страницы, задачи и агентов (см. `LinkedMarkdown`). */
export function KbMarkdown(props: KbMarkdownProps) {
  return <LinkedMarkdown {...props} />;
}
