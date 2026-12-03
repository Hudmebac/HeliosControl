"use client";

/**
 * Battery options, read and written through Command Centre.
 *
 * GivEnergy only exposes these through its cloud API, which a throttled key
 * blocks. Command Centre on the home PC reads and writes the same registers via
 * GivTCP, so this page talks to it directly and costs no API calls.
 */

import { useCallback, useEffect, useState } from "react";
import { getDataSourceSnapshot } from "@/hooks/use-data-source";
import {
  getLocalBatteryOptions,
  saveLocalBatteryOptions,
  type BatteryOptions,
} from "@/lib/command-centre";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

type Field = keyof BatteryOptions;

const FIELDS: { key: Field; label: string; help: string }[] = [
  {
    key: "reservePercent",
    label: "Battery reserve (%)",
    help: "The battery stops discharging at this level and holds it back for outages.",
  },
  {
    key: "chargeTargetPercent",
    label: "Charge target (%)",
    help: "How full a timed charge goes before it stops.",
  },
  {
    key: "dischargeTargetPercent",
    label: "Discharge target (%)",
    help: "How low a timed discharge goes before it stops.",
  },
];

export default function BatteryOptionsPage() {
  const [options, setOptions] = useState<BatteryOptions | null>(null);
  const [status, setStatus] = useState("Loading from Command Centre…");
  const [error, setError] = useState<string | null>(null);
  const [isSaving, setIsSaving] = useState(false);

  const config = useCallback(() => {
    const source = getDataSourceSnapshot();
    return source.baseUrl.trim()
      ? { baseUrl: source.baseUrl, token: source.token }
      : null;
  }, []);

  useEffect(() => {
    const target = config();
    if (!target) {
      setStatus("No Command Centre address configured.");
      setError("Set the Command Centre address in Settings → Data Source first.");
      return;
    }
    getLocalBatteryOptions(target)
      .then((loaded) => {
        setOptions(loaded);
        setStatus("Read from the inverter by Command Centre.");
        setError(null);
      })
      .catch((failure: unknown) => {
        setStatus("Could not read battery options.");
        setError(failure instanceof Error ? failure.message : String(failure));
      });
  }, [config]);

  const update = (key: Field, value: string) => {
    setOptions((current) => (current ? { ...current, [key]: Number(value) } : current));
  };

  const save = async () => {
    const target = config();
    if (!target || !options) return;
    setIsSaving(true);
    setError(null);
    try {
      const written = await saveLocalBatteryOptions(target, options);
      setOptions(written);
      setStatus("Saved to the inverter by Command Centre.");
    } catch (failure: unknown) {
      setStatus("Could not save.");
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setIsSaving(false);
    }
  };

  return (
    <div className="mx-auto max-w-xl py-8">
      <Card>
        <CardHeader>
          <CardTitle>Battery Options</CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          {FIELDS.map((field) => (
            <div key={field.key} className="space-y-1">
              <Label htmlFor={field.key}>{field.label}</Label>
              <Input
                id={field.key}
                type="number"
                min={0}
                max={100}
                value={options ? options[field.key] : ""}
                disabled={!options}
                onChange={(event) => update(field.key, event.target.value)}
              />
              <p className="text-xs text-muted-foreground">{field.help}</p>
            </div>
          ))}

          <p className="text-xs text-muted-foreground">{status}</p>
          {error && <p className="text-xs text-red-600">{error}</p>}

          <Button onClick={save} disabled={!options || isSaving}>
            {isSaving ? "Saving…" : "Save to inverter"}
          </Button>
          <p className="text-xs text-muted-foreground">
            Writes need <code>allowWrites</code> enabled on the Command Centre service; otherwise it
            refuses them and says so.
          </p>
        </CardContent>
      </Card>
    </div>
  );
}
