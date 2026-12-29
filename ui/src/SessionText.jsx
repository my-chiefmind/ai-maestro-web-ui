/** Safe rendering of one transcript message or comment, shared by the live and saved session views. */
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";

export const date = value => value ? new Date(value).toLocaleString() : "Unknown";
export const labels = { recent: "Recent activity", quiet: "Quiet", user: "You", assistant: "Agent", activity: "Tool" };
// Block elements take their own direction from their first strong character, so Persian and
// English paragraphs can alternate inside one message; code always stays LTR.
const auto = Tag => ({ node, ...props }) => <Tag dir="auto" {...props} />;
const heading = level => ({ node, children }) => { const Tag = "h" + Math.min(6, level + 3); return <Tag dir="auto">{children}</Tag>; };
const MESSAGE_COMPONENTS = {
  h1: heading(1), h2: heading(2), h3: heading(3), h4: heading(3), h5: heading(3), h6: heading(3),
  p: auto("p"), ul: auto("ul"), ol: auto("ol"), li: auto("li"), blockquote: auto("blockquote"),
  th: auto("th"), td: auto("td"),
  table: ({ node, ...props }) => <div className="session-table"><table dir="auto" {...props} /></div>,
  pre: ({ node, ...props }) => <pre dir="ltr" {...props} />,
  code: ({ node, ...props }) => <code dir="ltr" {...props} />,
  // A transcript never loads anything: images become their alt text, and only absolute web
  // and mail links are followed.
  img: ({ alt }) => <span className="muted">{alt ? `[image: ${alt}]` : "[image]"}</span>,
  a: ({ node, href, children }) => /^(https?:|mailto:)/i.test(href ?? "")
    ? <a href={href} target="_blank" rel="noopener noreferrer">{children}</a> : <span>{children}</span>,
};
// Transcripts are not HTML documents: turn the HTML constructs off in the parser so a tag is
// ordinary text and cannot swallow the Markdown (for example a code fence) that follows it.
function literalHtml() {
  const data = this.data();
  (data.micromarkExtensions ||= []).push({ disable: { null: ["htmlFlow", "htmlText"] } });
}
const MESSAGE_PLUGINS = [remarkGfm, literalHtml];
// Markdown becomes React elements (never innerHTML).
export function Text({ text }) {
  return <div className="session-md"><ReactMarkdown remarkPlugins={MESSAGE_PLUGINS} components={MESSAGE_COMPONENTS}>{text}</ReactMarkdown></div>;
}
