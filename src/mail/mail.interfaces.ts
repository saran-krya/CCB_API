export interface MailMessage {
  to: string;
  subject: string;
  html: string;
  text: string;
  /** What kind of mail this is, in a few words ("customer activation", "workflow SLA breach") — used only to label the log lines
   *  of a send so a support engineer can tell mails apart. Defaults to a generic "email". */
  purpose?: string;
  /** The catalogued e-mail event this message is for (EmailDispatchService sets it), recorded with the send so the Event Assignments screen can count
   *  the sends of each event. Absent for mail that is not an event (the SMTP test, the template editor's test). */
  eventCode?: string;
  /** The key of the template the message was rendered from, recorded with the send. */
  templateKey?: string;
}
