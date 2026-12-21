// The proposals filed on GitHub for what a page's panel shows: a link to each issue (and its rule's pull request),
// with its status in the colour of its mark on the diagram.

import { STATUS_COLOR, STATUS_TEXT, type ProposalInfo } from "./proposals";

export function ProposalList({ list }: { list: ProposalInfo[] }) {
  if (!list.length) return null;
  return (
    <div className="proposal-list">
      <h4>On GitHub</h4>
      <ul>
        {list.map((p) => (
          <li key={p.number}>
            <span className="dot" style={{ background: STATUS_COLOR[p.status] }} />{" "}
            <a href={p.url} target="_blank" rel="noreferrer">
              #{p.number}
            </a>{" "}
            {p.title}{" "}
            <span className="muted small">
              {STATUS_TEXT[p.status]}
              {p.pull ? (
                <>
                  {" · "}
                  <a href={p.pull.url} target="_blank" rel="noreferrer">
                    rule #{p.pull.number}
                  </a>
                </>
              ) : null}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}
