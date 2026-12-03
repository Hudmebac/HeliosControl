"use client"

import { useEffect, useRef, useState } from "react";
import type React from "react";
import { useApiKey } from "@/hooks/use-api-key";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useToast } from "@/hooks/use-toast";
import { KeyRound, Upload, Download, Trash2, Loader2, ClipboardPaste, Eye, EyeOff } from "lucide-react";

/**
 * API key entry.
 *
 * Deliberately a plain controlled input rather than a form library: this is the
 * one field people paste a long token into, and a library that owns the value
 * can swallow a paste (or reset it) with nothing on screen to explain why. Here
 * the value, the paste and the counter are all explicit.
 */
export function ApiKeyForm() {
  const {
    apiKey,
    saveApiKey,
    clearApiKey,
    exportApiKey,
    importApiKey,
    isLoading: isApiKeyHookLoading,
    isProcessingNewKey
  } = useApiKey();
  const { toast } = useToast();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [draft, setDraft] = useState(apiKey || "");
  const [isRevealed, setIsRevealed] = useState(false);
  // Only resync when the saved key changes (import, clear, first load), never
  // while someone is editing or pasting.
  const syncedKeyRef = useRef<string | null>(null);

  useEffect(() => {
    if (isProcessingNewKey) return;
    if (syncedKeyRef.current === apiKey) return;
    syncedKeyRef.current = apiKey;
    setDraft(apiKey || "");
  }, [apiKey, isProcessingNewKey]);

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    const key = draft.trim();
    if (!key) {
      toast({
        title: "API key is empty",
        description: "Paste or type your GivEnergy API key first.",
        variant: "destructive",
      });
      return;
    }
    try {
      await saveApiKey(key);
      toast({
        title: "API Key Saved",
        description: "Your GivEnergy API key has been stored locally and your system identifiers have been fetched.",
      });
    } catch (error: any) {
      toast({
        title: "Error Saving API Key",
        description: error.message || "Failed to save API Key or fetch initial data.",
        variant: "destructive",
      });
    }
  };

  const pasteFromClipboard = async () => {
    try {
      const text = (await navigator.clipboard.readText()).trim();
      if (!text) throw new Error("The clipboard is empty.");
      setDraft(text);
      toast({ title: "Pasted", description: `${text.length} characters read from the clipboard.` });
    } catch (error: any) {
      toast({
        title: "Could not read the clipboard",
        description:
          error?.message ||
          "The browser blocked clipboard access. Click the field and press Ctrl+V instead.",
        variant: "destructive",
      });
    }
  };

  const handleClearApiKey = () => {
    clearApiKey();
    setDraft("");
    toast({
      title: "API Key Cleared",
      description: "Your API key has been removed.",
    });
  };

  const handleExportApiKey = () => {
    if (!apiKey) {
      toast({
        title: "Export Failed",
        description: "No API key set to export.",
        variant: "destructive",
      });
      return;
    }
    try {
      exportApiKey();
      toast({
        title: "API Key Exported",
        description: "Your API key has been prepared for download.",
      });
    } catch (error) {
      toast({
        title: "Export Failed",
        description: "Could not export API key.",
        variant: "destructive",
      });
    }
  };

  const handleImportClick = () => {
    fileInputRef.current?.click();
  };

  const handleFileImport = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (file) {
      try {
        await importApiKey(file);
        toast({
          title: "API Key Imported",
          description: "API key successfully imported, saved, and system identifiers fetched.",
        });
      } catch (e: any) {
        toast({
          title: "Import Failed",
          description: e.message || "Could not import API key from file.",
          variant: "destructive",
        });
      }
    }
  };

  if (isApiKeyHookLoading) {
    return (
      <div className="flex justify-center items-center py-8">
        <Loader2 className="h-6 w-6 animate-spin text-primary" />
        <p className="ml-2 text-sm">Loading API Key status...</p>
      </div>
    );
  }

  return (
    <form onSubmit={handleSubmit} className="space-y-6">
      <div className="space-y-2">
        <Label htmlFor="apiKey">GivEnergy API Key</Label>
        <div className="flex gap-2">
          <Input
            id="apiKey"
            type={isRevealed ? "text" : "password"}
            name="apiKey"
            placeholder="Enter your API key"
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            onPaste={(event) => {
              // Take the paste here rather than trusting anything downstream: a
              // swallowed paste looks exactly like a broken field.
              const text = event.clipboardData.getData("text").trim();
              if (!text) return;
              event.preventDefault();
              setDraft(text);
            }}
            onDrop={(event) => {
              const text = event.dataTransfer.getData("text").trim();
              if (!text) return;
              event.preventDefault();
              setDraft(text);
            }}
            autoComplete="off"
            spellCheck={false}
          />
          <Button
            type="button"
            variant="outline"
            className="shrink-0"
            onClick={() => setIsRevealed((shown) => !shown)}
            aria-label={isRevealed ? "Hide API key" : "Show API key"}
          >
            {isRevealed ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
          </Button>
        </div>
        <p className="text-xs text-muted-foreground">
          {draft.length > 0
            ? `${draft.length} characters in the field${draft === apiKey ? " (matches the saved key)" : ", not saved yet"}.`
            : "Nothing in the field yet. Paste with Ctrl+V, the Paste button, or drag the key in."}
        </p>
      </div>

      <input
        type="file"
        accept=".json"
        ref={fileInputRef}
        onChange={handleFileImport}
        className="hidden"
        aria-hidden="true"
      />

      <div className="flex flex-col sm:flex-row justify-between gap-2 pt-2">
        <div className="flex gap-2 flex-wrap">
          <Button type="button" variant="outline" onClick={() => void pasteFromClipboard()} disabled={isProcessingNewKey}>
            <ClipboardPaste className="mr-2 h-4 w-4" /> Paste
          </Button>
          <Button type="button" variant="outline" onClick={handleImportClick} disabled={isProcessingNewKey}>
            <Upload className="mr-2 h-4 w-4" /> Import
          </Button>
          {apiKey && (
            <Button type="button" variant="outline" onClick={handleExportApiKey} disabled={isProcessingNewKey}>
              <Download className="mr-2 h-4 w-4" /> Export
            </Button>
          )}
        </div>
        <div className="flex gap-2 flex-wrap">
          {apiKey && (
            <Button type="button" variant="destructive" onClick={handleClearApiKey} disabled={isProcessingNewKey}>
              <Trash2 className="mr-2 h-4 w-4" /> Clear
            </Button>
          )}
          <Button type="submit" disabled={isProcessingNewKey || draft.trim().length === 0}>
            {isProcessingNewKey ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <KeyRound className="mr-2 h-4 w-4" />}
            Save Key
          </Button>
        </div>
      </div>
    </form>
  );
}
