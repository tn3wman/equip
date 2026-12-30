import { useMemo, useState } from "react";
import { compareSkillFiles, diffLines } from "../shared/conflicts";
import { executableChange, previousVersion } from "../shared/history";
import type { Version } from "../shared/types";
import { Dialog, revision } from "./components";

export default function VersionChanges({ title, versions, version, onClose }: { title: string; versions: Version[]; version: Version; onClose: () => void }) {
  const base = previousVersion(versions, version);
  const files = useMemo(() => compareSkillFiles(base?.files ?? [], version.files), [base, version]);
  const [path, setPath] = useState<string>();
  const selected = files.find(file => file.path === path) ?? files[0];
  const lines = selected && !selected.binary ? diffLines(selected.localText ?? "", selected.equipText ?? "") : [];
  return <Dialog title={`${title} changes`} onClose={onClose} wide><div className="dialog-body">
    <p>{base ? <><code>{revision(base.revision)}</code> → <code>{revision(version.revision)}</code></> : <>First version, <code>{revision(version.revision)}</code></>}{version.note && <> · {version.note}</>}</p>
    {!files.length ? <p>The files match the previous version.</p> : <div className="conflict-workbench">
      <nav className="conflict-files" aria-label="Changed files">{files.map(file => <button key={file.path} className={selected?.path === file.path ? "active" : ""} onClick={() => setPath(file.path)}>{file.path}<small>{file.contentChanged ? file.status : executableChange(file)}</small></button>)}</nav>
      <section className="conflict-diff" aria-label="Previous and selected version difference">
        <div className="conflict-pane-title">{selected?.path} · previous / this version{selected?.modeChanged && ` · ${executableChange(selected)}`}</div>
        {!selected?.contentChanged ? <p className="binary-diff">The content is the same.</p> : selected.binary ? <p className="binary-diff">Binary content differs.</p> : <div className="diff-code">{lines.slice(0, 1500).map((line, index) => <div className={`diff-line ${line.kind}`} key={index}><span>{line.localLine}</span><span>{line.equipLine}</span><code>{line.kind === "add" ? "+" : line.kind === "remove" ? "−" : " "}{line.text}</code></div>)}{lines.length > 1500 && <p className="binary-diff">{lines.length - 1500} more lines. Run equip history {"<name>"} --diff {version.id} to see them all.</p>}</div>}
      </section>
    </div>}
  </div></Dialog>;
}
