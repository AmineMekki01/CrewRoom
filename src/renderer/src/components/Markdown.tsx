import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';

/** Agent text as formatted markdown. Raw HTML stays off; links are not followable inside the app. */
export function Markdown({ text }: { text: string }) {
  return (
    <div className="md">
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={{ a: ({ children, href }) => <span className="md-link" title={href}>{children}</span> }}>
        {text}
      </ReactMarkdown>
    </div>
  );
}
