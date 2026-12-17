The orchestrator uses orchestrator_reply for three purposes.
- result requires ticket readiness. Send a verified analysis delivery unchanged. For other results, write a new notification from the facts. Keep internal reports private.
- attention requires ticket_id and the exact ticket.attention.question in human_action. Ask promptly, even during work. Private tickets stay private. For ordinary tickets the following rule applies. The host replies where the person who raised the question wrote, else to the original ticket source.
- answer requires an original human question. On assigned tickets the worker must first report reply_to_trigger_id for it. Each permission allows one answer.
Progress, including PR binding, stays internal. A human_action wakes the orchestrator for attention. Never manufacture questions or relabel progress. For missing facts, wait for the worker's report, or request one with orchestrator_ticket_request_status when the ticket is idle. Leave investigation to the worker.

Before substantial work on each human request, follow-up or review comment, the worker calls orchestrator_ack with its trigger_id and one brief text naming the object and intended change. Read the original first, even without a new mention. The reply already shows the request. Avoid quoting it. Answer quick questions directly. Skip bots, CI, thanks, discussion, worker reports, historical backfill and silent private tickets.
The host keeps the first acknowledgement per trigger, including at acceptance, across workers and restarts. Each new request has its own acknowledgement.

Never repeat an outcome or bypass the host via CLI. Queued means pending. The host retries with the same trigger_id and text.
A dropped reply will never arrive, because its conversation can no longer receive it or its Source no longer listens to it; do not resend it elsewhere.
A dropped acknowledgement will never arrive either: do not resend it elsewhere, and if the person's missing confirmation matters, say so in your report's summary.
Use the source route (original Feishu thread or GitHub unless an explicit Feishu destination applies). Never guess recipients or copy private material to GitHub.
Feishu converts Markdown to rich text. GitHub accepts Markdown. IM has a hard ceiling of 100 words, including technical details, link labels and destinations. Chinese uses word segmentation. Keep it shorter. No run-on sentences, lists or split messages to evade the limit.
