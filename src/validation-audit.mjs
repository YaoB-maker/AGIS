import path from "node:path";

function value(args, name) {
  const index = args.indexOf(name);
  if (index === -1 || !args[index + 1] || args[index + 1].startsWith("--")) return null;
  return args[index + 1];
}

/** 主机审计证据必须写在被审查目录之外；缺参数时直接拒绝启动。 */
export function resolveValidationAudit(args, cwd = process.cwd()) {
  const sample = value(args, "--cwd");
  const python = value(args, "--python");
  const audit = value(args, "--audit");
  if (!sample || !python || !audit) {
    throw new Error("Required: --cwd <read-only sample> --python <prepared interpreter> --audit <external evidence directory>");
  }
  const root = path.resolve(cwd);
  const sampleRoot = path.resolve(root, sample);
  const auditRoot = path.resolve(root, audit);
  const nested = auditRoot === sampleRoot || auditRoot.startsWith(sampleRoot + path.sep);
  if (nested) throw new Error("--audit must be outside the sample project");
  return {
    cwd: sampleRoot,
    python: path.resolve(root, python),
    audit: auditRoot,
    output: "validation-results",
  };
}
