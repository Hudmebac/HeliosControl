
"use client";

import { AuthenticationArea } from "@/components/auth/AuthenticationArea";
import { AccountCard } from "@/components/account/AccountCard";
import {
  SheetContent,
  SheetHeader,
  SheetTitle,
  SheetDescription,
} from "@/components/ui/sheet";
import { Separator } from "@/components/ui/separator";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useAppSettings } from "@/hooks/use-app-settings";
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
} from "@/components/ui/accordion";
import { Button } from "@/components/ui/button";
import { Activity, Loader2, RefreshCw, Server } from "lucide-react";
import { useApiKey } from "@/hooks/use-api-key";
import { ApiUsagePanel } from "@/components/settings/ApiUsagePanel";
import { DataSourcePanel } from "@/components/settings/DataSourcePanel";

export function SettingsSheetContent() {
  const { refreshInterval, setRefreshInterval, refreshIntervalOptions, isSettingsLoaded } = useAppSettings();
  const { apiKey, inverterSerial, evChargerId, deviceIDsError, fetchAndSetDeviceIDs, isDeviceIDsLoading } = useApiKey();

  return (
    <SheetContent className="w-full sm:max-w-lg overflow-y-auto">
      <SheetHeader>
        <SheetTitle>Application Settings</SheetTitle>
        <SheetDescription>
          Manage your API key, account details, and application preferences here.
        </SheetDescription>
      </SheetHeader>
      <div className="py-6 space-y-6">
        
        <Accordion type="multiple" className="w-full">
          <AccordionItem value="authentication">
            <AccordionTrigger className="text-lg font-semibold hover:no-underline">
              Authentication
            </AccordionTrigger>
            <AccordionContent className="pt-4">
              <AuthenticationArea />
            </AccordionContent>
          </AccordionItem>

          <AccordionItem value="system-identifiers">
            <AccordionTrigger className="text-lg font-semibold hover:no-underline">
              System Identifiers
            </AccordionTrigger>
            <AccordionContent className="pt-4 space-y-4">
              <div>
                <Label className="font-medium">Inverter Serial Number:</Label>
                <div className="flex items-center gap-2">
                  <span className="text-sm text-muted-foreground break-all">{inverterSerial || 'N/A'}</span>
                </div>
                {!inverterSerial && (
                  <p className="mt-1 text-xs text-muted-foreground">
                    {deviceIDsError
                      ? `Could not look it up: ${deviceIDsError} It is filled in from Command Centre when that is configured.`
                      : 'Looked up once from GivEnergy, or from Command Centre when the key is rate-limited.'}
                  </p>
                )}
              </div>

              <Separator /> {/* Add a separator for better visual separation */}

              <div>
                <Label className="font-medium">EV Charger ID (UUID):</Label>
                <div className="flex items-center space-x-2">
                  <span className="text-sm text-muted-foreground break-all">{evChargerId || 'N/A'}</span>
                </div>
              </div>

              <Separator />

              <div className="space-y-2">
                <p className="text-xs text-muted-foreground">
                  Identifiers are stored in this browser and only looked up again when you ask, which
                  avoids spending API calls on every visit.
                </p>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={!apiKey || isDeviceIDsLoading}
                  onClick={() => apiKey && fetchAndSetDeviceIDs(apiKey)}
                >
                  {isDeviceIDsLoading ? (
                    <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                  ) : (
                    <RefreshCw className="mr-2 h-4 w-4" />
                  )}
                  Look up devices again
                </Button>
              </div>
            </AccordionContent>
          </AccordionItem>

          <AccordionItem value="account-details">
            <AccordionTrigger className="text-lg font-semibold hover:no-underline">
              Account Details
            </AccordionTrigger>
            <AccordionContent className="pt-4">
              <AccountCard />
            </AccordionContent>
          </AccordionItem>

          <AccordionItem value="data-source">
            <AccordionTrigger className="text-lg font-semibold hover:no-underline">
              <span className="flex items-center">
                <Server className="mr-2 h-4 w-4 text-muted-foreground" />
                Data Source
              </span>
            </AccordionTrigger>
            <AccordionContent className="pt-4">
              <DataSourcePanel />
            </AccordionContent>
          </AccordionItem>

          <AccordionItem value="api-usage">
            <AccordionTrigger className="text-lg font-semibold hover:no-underline">
              <span className="flex items-center">
                <Activity className="mr-2 h-4 w-4 text-muted-foreground" />
                API Usage
              </span>
            </AccordionTrigger>
            <AccordionContent className="pt-4">
              <ApiUsagePanel />
            </AccordionContent>
          </AccordionItem>
        </Accordion>

        <Separator />
        
        <div>
          <h3 className="text-lg font-semibold mb-3 text-foreground">Preferences</h3>
          <div className="space-y-2 p-3 bg-muted/50 rounded-md">
            <Label htmlFor="refresh-interval" className="font-medium">Dashboard Refresh Interval</Label>
            {isSettingsLoaded ? (
              <Select
                value={String(refreshInterval)}
                onValueChange={(value) => setRefreshInterval(Number(value))}
              >
                <SelectTrigger id="refresh-interval" className="w-full">
                  <SelectValue placeholder="Select interval" />
                </SelectTrigger>
                <SelectContent>
                  {refreshIntervalOptions.map((option) => (
                    <SelectItem key={option} value={String(option)}>
                      {option >= 60
                        ? `${option / 60} minute${option === 60 ? '' : 's'}`
                        : `${option} seconds`}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            ) : (
              <div className="h-10 w-full bg-background animate-pulse rounded-md" />
            )}
            <p className="text-xs text-muted-foreground">
              How often the dashboard data should automatically refresh.
            </p>
          </div>
        </div>
      </div>
    </SheetContent>
  );
}
