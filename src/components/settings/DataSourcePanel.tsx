"use client";

import { useEffect, useState } from "react";
import { AlertTriangle, CheckCircle2, ClipboardPaste, Loader2, Server } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Separator } from "@/components/ui/separator";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useDataSource, type DataSourceKind } from "@/hooks/use-data-source";
import {
  getCommandCentreHealth,
  getGivTcpKeyReport,
  CommandCentreError,
  type GivTcpKeyReport,
} from "@/lib/command-centre";

/**
 * Choose where live data comes from.
 *
 * Command Centre reads the inverter locally, so refreshing costs no GivEnergy
 * API calls. The cloud option remains for when the service or the home network
 * is unreachable.
 */
export function DataSourcePanel() {
  const { dataSource, setDataSource } = useDataSource();
  const [isTesting, setIsTesting] = useState(false);
  // An https page cannot call http://localhost - the browser blocks it as mixed
  // content, which is exactly what a Netlify deploy of this app is.
  const [isSecurePage, setIsSecurePage] = useState(false);

  useEffect(() => {
    setIsSecurePage(window.location.protocol === "https:");
  }, []);

  const [testResult, setTestResult] = useState<{ ok: boolean; message: string } | null>(null);
  const [keyReport, setKeyReport] = useState<GivTcpKeyReport | null>(null);
  const [isCheckingKeys, setIsCheckingKeys] = useState(false);

  // Clipboard access is not always allowed in an embedded frame, so a failed
  // read is reported rather than silently doing nothing.
  const pasteInto = async (field: "baseUrl" | "token") => {
    try {
      const text = (await navigator.clipboard.readText()).trim();
      if (!text) throw new Error("The clipboard is empty.");
      setTestResult(null);
      setDataSource({ [field]: text });
    } catch (error) {
      setTestResult({
        ok: false,
        message:
          error instanceof Error
            ? `Could not read the clipboard: ${error.message}`
            : "Could not read the clipboard. Click the field and press Ctrl+V instead.",
      });
    }
  };

  const handleTest = async () => {
    setIsTesting(true);
    setTestResult(null);
    try {
      const health = await getCommandCentreHealth({
        baseUrl: dataSource.baseUrl,
        token: dataSource.token,
      });
      const inverter = health.inverter?.serial
        ? ` — inverter ${health.inverter.serial}${health.inverter.model ? ` (${health.inverter.model})` : ''}`
        : "";
      const source = health.source ? ` via ${health.source}` : "";
      const version = health.version ? ` (service ${health.version})` : "";
      setTestResult({
        ok: true,
        message: `Connected${source}${inverter}${version}.`,
      });
    } catch (error) {
      setTestResult({
        ok: false,
        message:
          error instanceof CommandCentreError
            ? error.message
            : "Could not reach Command Centre.",
      });
    } finally {
      setIsTesting(false);
    }
  };

  const handleCheckKeys = async () => {
    setIsCheckingKeys(true);
    setKeyReport(null);
    setTestResult(null);
    try {
      setKeyReport(
        await getGivTcpKeyReport({ baseUrl: dataSource.baseUrl, token: dataSource.token })
      );
    } catch (error) {
      setTestResult({
        ok: false,
        message:
          error instanceof CommandCentreError
            ? error.message
            : "Could not read GivTCP register names.",
      });
    } finally {
      setIsCheckingKeys(false);
    }
  };

  return (
    <div className="space-y-4">
      <div className="space-y-2">
        <Label htmlFor="data-source" className="text-sm font-medium">
          Where should live data come from?
        </Label>
        <Select
          value={dataSource.kind}
          onValueChange={(value) => {
            setTestResult(null);
            setDataSource({ kind: value as DataSourceKind });
          }}
        >
          <SelectTrigger id="data-source" className="w-full">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="command-centre">Helios Command Centre (local)</SelectItem>
            <SelectItem value="cloud">GivEnergy Cloud API</SelectItem>
          </SelectContent>
        </Select>
        <p className="text-xs text-muted-foreground">
          {dataSource.kind === "command-centre"
            ? "Reads your inverter on the home network. Uses no GivEnergy API calls, so it is not limited by the monthly allowance."
            : dataSource.baseUrl.trim()
              ? "Every refresh costs API calls against your monthly allowance. If the allowance is spent, or GivEnergy throttles the app, reads switch to the Command Centre address below."
              : "Every refresh costs API calls against your monthly allowance. Add a Command Centre address below and it also becomes the fallback used when the allowance is spent or GivEnergy throttles us."}
        </p>
      </div>

      <Separator />

      <div className="space-y-2">
        <Label htmlFor="cc-url" className="flex items-center text-sm font-medium">
          <Server className="mr-2 h-4 w-4 text-muted-foreground" />
          Command Centre address
        </Label>
        <Input
          id="cc-url"
          placeholder="http://192.168.1.10:8080"
          value={dataSource.baseUrl}
          onChange={(event) => {
            setTestResult(null);
            setDataSource({ baseUrl: event.target.value });
          }}
          onPaste={(event) => {
            const text = event.clipboardData.getData("text").trim();
            if (!text) return;
            event.preventDefault();
            setTestResult(null);
            setDataSource({ baseUrl: text });
          }}
          autoComplete="off"
          spellCheck={false}
        />
        <p className="text-xs text-muted-foreground">
          At home this is the PC&apos;s LAN address. Away from home use the tunnel address instead.
        </p>
        {isSecurePage && dataSource.baseUrl.trim().toLowerCase().startsWith("http://") && (
          <p className="flex items-start gap-2 text-xs text-amber-600">
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <span>
              This page is served over HTTPS, so the browser blocks plain-http calls to
              Command Centre. Open Helios Control at http://localhost:3000 on the PC (or put
              Command Centre behind HTTPS) to use the local service.
            </span>
          </p>
        )}
      </div>

      <div className="space-y-2">
        <Label htmlFor="cc-token" className="text-sm font-medium">
          Access token
        </Label>
        <div className="flex gap-2">
          <Input
            id="cc-token"
            type="password"
            placeholder="Token shown by Command Centre"
            value={dataSource.token}
            onChange={(event) => {
              setTestResult(null);
              setDataSource({ token: event.target.value });
            }}
            onPaste={(event) => {
              const text = event.clipboardData.getData("text").trim();
              if (!text) return;
              event.preventDefault();
              setTestResult(null);
              setDataSource({ token: text });
            }}
            autoComplete="off"
            spellCheck={false}
          />
          <Button
            type="button"
            variant="outline"
            className="shrink-0"
            onClick={() => void pasteInto("token")}
          >
            <ClipboardPaste className="mr-2 h-4 w-4" />
            Paste
          </Button>
        </div>
        <p className="text-xs text-muted-foreground">
          Stored in this browser only. It protects the service from unauthorised access.
        </p>
      </div>

      <Button
        type="button"
        variant="outline"
        className="w-full"
        disabled={isTesting || !dataSource.baseUrl.trim()}
        onClick={handleTest}
      >
        {isTesting ? (
          <Loader2 className="mr-2 h-4 w-4 animate-spin" />
        ) : (
          <CheckCircle2 className="mr-2 h-4 w-4" />
        )}
        Test connection
      </Button>

      {testResult && (
        <p
          className={`flex items-start gap-2 text-xs ${
            testResult.ok ? "text-green-600" : "text-destructive"
          }`}
        >
          {testResult.ok ? (
            <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" />
          ) : (
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
          )}
          <span className="break-words">{testResult.message}</span>
        </p>
      )}

      <Button
        type="button"
        variant="outline"
        className="w-full"
        disabled={isCheckingKeys || !dataSource.baseUrl.trim()}
        onClick={handleCheckKeys}
      >
        {isCheckingKeys ? (
          <Loader2 className="mr-2 h-4 w-4 animate-spin" />
        ) : (
          <Server className="mr-2 h-4 w-4" />
        )}
        Check GivTCP register names
      </Button>

      {keyReport && (
        <div className="space-y-2 rounded-md border p-3 text-xs">
          <p className={keyReport.missing.length ? "text-amber-600" : "text-green-600"}>
            Found {keyReport.foundCount} of {keyReport.expectedCount} names this app reads or
            writes ({keyReport.availableKeyCount} keys in /readData).
          </p>
          {keyReport.missing.length > 0 && (
            <p className="break-words text-destructive">
              Missing: {keyReport.missing.join(", ")}. Anything that needs these will fail —
              reads return empty values and writes are refused.
            </p>
          )}
          {Object.entries(keyReport.found).filter(([, hit]) => hit.foundAs !== hit.write).length >
            0 && (
            <p className="break-words text-amber-600">
              Read under a different name:{" "}
              {Object.entries(keyReport.found)
                .filter(([, hit]) => hit.foundAs !== hit.write)
                .map(([id, hit]) => `${id} read as ${hit.foundAs}, written as ${hit.write}`)
                .join("; ")}
              . Values still work; a write may be refused until the names match.
            </p>
          )}
          <details>
            <summary className="cursor-pointer text-muted-foreground">
              Show every key /readData returned
            </summary>
            <p className="mt-1 break-words text-muted-foreground">
              {keyReport.availableKeys.join(", ")}
            </p>
          </details>
        </div>
      )}

      <div className="rounded-md bg-muted/50 p-3 text-xs text-muted-foreground space-y-1">
        <p>
          Command Centre must allow requests from this app&apos;s address (CORS). If the test
          fails from a browser but works on the PC, that is usually the cause.
        </p>
        <p>
          If the service is unreachable the dashboard will report it rather than silently
          switching to the cloud API and spending your allowance.
        </p>
      </div>
    </div>
  );
}
