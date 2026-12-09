import { AutopilotDecisions, type AutopilotDecisionsProps } from "./AutopilotDecisions.tsx";

/** Успешные ответы судьи и выходы из пауз, включая отменённые, из общего журнала решений. */
export function JudgedQuestions(props: AutopilotDecisionsProps) {
  return <AutopilotDecisions {...props} judged />;
}
