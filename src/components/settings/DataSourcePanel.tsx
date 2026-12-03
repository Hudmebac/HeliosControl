"use client";

import { useState } from "react";
import { AlertTriangle, CheckCircle2, Loader2, Server } from "lucide-react";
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
import { getCommandCentreHealth, CommandCentreError } from "@/lib/command-centre";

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
  const [testResult, setTestResult] = useState<{ ok: boolean; message: string } | null>(null);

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
      setTestResult({
        ok: true,
        message: `Connected${source}${inverter}.`,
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
            : "Every refresh costs API calls against your monthly allowance. Use this when Command Centre is unavailable."}
        </p>
      </div>

      {dataSource.kind === "command-centre" && (
        <>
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
              autoComplete="off"
              spellCheck={false}
            />
            <p className="text-xs text-muted-foreground">
              At home this is the PC&apos;s LAN address. Away from home use the tunnel address instead.
            </p>
          </div>

          <div className="space-y-2">
            <Label htmlFor="cc-token" className="text-sm font-medium">
              Access token
            </Label>
            <Input
              id="cc-token"
              type="password"
              placeholder="Token shown by Command Centre"
              value={dataSource.token}
              onChange={(event) => {
                setTestResult(null);
                setDataSource({ token: event.target.value });
              }}
              autoComplete="off"
            />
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
        </>
      )}
    </div>
  );
}
