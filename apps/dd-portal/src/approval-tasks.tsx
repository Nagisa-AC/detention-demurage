"use client";

import { useState } from "react";
import { Badge } from "./records-view";
import { shortMoney, type ApprovalTask } from "./records";

/**
 * The waiting requests, soonest deadline first. The first `limit` are listed; "Show more" lists the rest in
 * place, so a request past the first page is still one step away. Only an approver is ever sent this list.
 */
export function ApprovalTasks({ tasks, limit }: { tasks: readonly ApprovalTask[]; limit: number }) {
  const [all, setAll] = useState(false);
  const shown = all ? tasks : tasks.slice(0, limit);
  const more = tasks.length - shown.length;
  return (
    <>
      {shown.map((task) => (
        <div className="w-task" key={task.id}>
          <div className="w-tasktext">
            <h3>
              {task.carrier}
              {task.late ? (
                <>
                  {" "}
                  <Badge status={{ label: "Late request", tone: "gold" }} />
                </>
              ) : null}
            </h3>
            <p>
              Invoice <span className="w-mono">{task.invoiceNumber}</span>
              <span> · </span>
              {task.reference}
            </p>
          </div>
          <span className="w-due">{task.reviewBy === null ? "" : `Review by ${task.reviewBy}`}</span>
          <strong className="w-amount">{task.requested === null ? <small>Review only</small> : shortMoney(task.requested.amount, task.requested.currency)}</strong>
          <a className="w-btn" href={`/disputes/${encodeURIComponent(task.id)}`} aria-label={`Review ${task.carrier} dispute for ${task.invoiceNumber}`}>
            Review
          </a>
        </div>
      ))}
      {more > 0 ? (
        <div className="w-pad w-more">
          <button type="button" className="w-btn" onClick={() => setAll(true)}>
            Show {more} more
          </button>
        </div>
      ) : null}
    </>
  );
}
