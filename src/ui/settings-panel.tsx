// The provider's settings (DESIGN §11, §12): the CNAME target, apex IPs,
// grace periods and demo mode. PUT /settings needs the ETag it was loaded
// with; a 412 means they changed elsewhere, so the form reloads them.
import { useCallback, useEffect, useState } from "react";
import { Button, Surface, Text } from "@cloudflare/kumo";
import { ApiError, type Api } from "./api";
import {
  DEFAULT_FORM,
  fieldErrors,
  formToSettings,
  settingsToForm,
  type SettingsForm
} from "./forms";

const INPUT =
  "w-full rounded-lg border border-kumo-line bg-kumo-base px-3 py-1.5 text-sm text-kumo-default focus:outline-none focus:ring-2 focus:ring-kumo-ring";

function Field({
  label,
  hint,
  error,
  children
}: {
  label: string;
  hint?: string;
  error?: string;
  children: React.ReactNode;
}) {
  return (
    <label className="block space-y-1">
      <Text size="xs" bold>
        {label}
      </Text>
      {children}
      {hint && !error && (
        <div>
          <Text size="xs" variant="secondary">
            {hint}
          </Text>
        </div>
      )}
      {error && <div className="text-xs text-kumo-danger">{error}</div>}
    </label>
  );
}

export function SettingsPanel({
  api,
  onSaved
}: {
  api: Api;
  onSaved?: () => void;
}) {
  const [form, setForm] = useState<SettingsForm>(DEFAULT_FORM);
  const [etag, setEtag] = useState<string | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [message, setMessage] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    const r = await api.getSettings();
    setForm(settingsToForm(r.data.settings));
    setEtag(r.etag);
  }, [api]);

  useEffect(() => {
    load().catch((e: unknown) =>
      setMessage(e instanceof Error ? e.message : "Could not load settings.")
    );
  }, [load]);

  const set = <K extends keyof SettingsForm>(k: K, v: SettingsForm[K]) =>
    setForm((f) => ({ ...f, [k]: v }));

  const save = async () => {
    setMessage(null);
    const local = formToSettings(form);
    if (!local.ok) {
      setErrors(local.errors);
      return;
    }
    setErrors({});
    if (etag === null) return;
    setSaving(true);
    try {
      const r = await api.putSettings(local.settings, etag);
      setEtag(r.etag);
      setForm(settingsToForm(r.data.settings));
      setMessage(
        r.data.reset > 0
          ? `Saved. ${r.data.reset} hostname${r.data.reset === 1 ? "" : "s"} reset to not checked; start a sweep.`
          : "Saved."
      );
      onSaved?.();
    } catch (e) {
      if (e instanceof ApiError && e.status === 400) {
        setErrors(fieldErrors(e.problem));
        setMessage(e.message);
      } else if (e instanceof ApiError && e.status === 412) {
        await load();
        setMessage(
          "The settings changed elsewhere and were reloaded. Check them and save again."
        );
      } else {
        setMessage(e instanceof Error ? e.message : "Could not save.");
      }
    } finally {
      setSaving(false);
    }
  };

  return (
    <Surface className="rounded-xl ring ring-kumo-line p-4 space-y-4">
      <div>
        <Text size="sm" bold>
          Settings
        </Text>
        <div>
          <Text size="xs" variant="secondary">
            Manual mode: releases change only HostBusters' own records. Saving
            changed settings resets every class to not checked.
          </Text>
        </div>
      </div>
      <Field
        label="CNAME target"
        hint="The name your customers point their hostnames at."
        error={errors.saas_target}
      >
        <input
          className={INPUT}
          value={form.saasTarget}
          onChange={(e) => set("saasTarget", e.target.value)}
          placeholder="customers.your-saas.example"
          spellCheck={false}
        />
      </Field>
      <Field
        label="Apex IPs"
        hint="Addresses or ranges (at most /24 or /48) that also mean a hostname routes to you. Commas or spaces between them."
        error={errors.apex_ips}
      >
        <input
          className={INPUT}
          value={form.apexIps}
          onChange={(e) => set("apexIps", e.target.value)}
          placeholder="192.0.2.0/24"
          spellCheck={false}
        />
      </Field>
      <div className="grid grid-cols-2 gap-3">
        <Field
          label="Grace days, abandoned"
          error={errors.grace_days_abandoned}
        >
          <input
            className={INPUT}
            inputMode="numeric"
            value={form.graceDaysAbandoned}
            onChange={(e) => set("graceDaysAbandoned", e.target.value)}
          />
        </Field>
        <Field label="Grace days, captive" error={errors.grace_days_captive}>
          <input
            className={INPUT}
            inputMode="numeric"
            value={form.graceDaysCaptive}
            onChange={(e) => set("graceDaysCaptive", e.target.value)}
          />
        </Field>
      </div>
      <label className="flex items-center gap-2">
        <input
          type="checkbox"
          checked={form.demoMode}
          onChange={(e) => set("demoMode", e.target.checked)}
        />
        <Text size="xs">Demo mode (grace periods shortened to a minute)</Text>
      </label>
      <div className="flex items-center gap-3">
        <Button
          variant="primary"
          size="sm"
          disabled={saving || etag === null}
          onClick={save}
        >
          {saving ? "Saving..." : "Save settings"}
        </Button>
        {message !== null && (
          <Text size="xs" variant="secondary">
            {message}
          </Text>
        )}
      </div>
    </Surface>
  );
}
