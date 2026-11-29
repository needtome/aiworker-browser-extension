/** A durable client question. The core stores the continuation and resumes at this step with the answer. */
export class OwnerQuestion extends Error {
  constructor({ question, options = [], answerType = "text", into = "", stepPath = "", path = [], state = {} }) {
    super("задание ждёт ответа владельца");
    this.code = "OWNER_QUESTION";
    this.question = `${question || ""}`.slice(0, 3000);
    this.options = Array.isArray(options) ? options.slice(0, 12).map((value) => `${value}`.slice(0, 160)) : [];
    this.answer_type = answerType;
    this.into = `${into || ""}`.slice(0, 120);
    this.step_path = `${stepPath || ""}`.slice(0, 240);
    this.path = Array.isArray(path) ? path : [];
    this.state = state && typeof state === "object" ? state : {};
  }
}
