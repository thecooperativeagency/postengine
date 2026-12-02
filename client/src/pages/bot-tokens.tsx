import { useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { KeyRound } from "lucide-react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Checkbox } from "@/components/ui/checkbox";
import { PageHeader, PageShell } from "@/components/page-shell";
import { apiRequest, queryClient } from "@/lib/queryClient";

const SCOPES = [
  "queue:read",
  "posts:review",
  "posts:publish",
  "cadence:write",
  "drafts:write",
] as const;

type BotScope = (typeof SCOPES)[number];

const PRESETS: Record<string, BotScope[]> = {
  posty: ["queue:read", "posts:review", "posts:publish", "cadence:write"],
  daisy: ["queue:read", "drafts:write"],
};

type BotTokenRow = {
  id: number;
  name: string;
  scopes: BotScope[];
  createdAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
};

type IssuedToken = {
  token: string;
  bot: BotTokenRow;
};

function formatWhen(value: string | null) {
  if (!value) return "Never";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString();
}

export default function BotTokens() {
  const [name, setName] = useState("");
  const [scopes, setScopes] = useState<BotScope[]>([...PRESETS.posty]);
  const [issued, setIssued] = useState<IssuedToken | null>(null);
  const [error, setError] = useState("");

  const tokens = useQuery<{ bots: BotTokenRow[] }>({
    queryKey: ["/api/admin/bot-tokens"],
    queryFn: async () => {
      const res = await apiRequest("GET", "/api/admin/bot-tokens");
      return res.json();
    },
  });

  const refresh = () => {
    queryClient.invalidateQueries({ queryKey: ["/api/admin/bot-tokens"] });
  };

  const createToken = useMutation({
    mutationFn: async () => {
      const res = await apiRequest("POST", "/api/admin/bot-tokens", { name, scopes });
      return res.json() as Promise<IssuedToken>;
    },
    onSuccess: (result) => {
      setIssued(result);
      setError("");
      setName("");
      refresh();
    },
    onError: (err: Error) => setError(err.message),
  });

  const revokeToken = useMutation({
    mutationFn: async (id: number) => {
      await apiRequest("POST", `/api/admin/bot-tokens/${id}/revoke`);
    },
    onSuccess: () => {
      setError("");
      refresh();
    },
    onError: (err: Error) => setError(err.message),
  });

  const reissueToken = useMutation({
    mutationFn: async (id: number) => {
      const res = await apiRequest("POST", `/api/admin/bot-tokens/${id}/reissue`);
      return res.json() as Promise<IssuedToken>;
    },
    onSuccess: (result) => {
      setIssued(result);
      setError("");
      refresh();
    },
    onError: (err: Error) => setError(err.message),
  });

  const toggleScope = (scope: BotScope, checked: boolean) => {
    setScopes((current) => {
      if (checked) return current.includes(scope) ? current : [...current, scope];
      return current.filter((item) => item !== scope);
    });
  };

  return (
    <PageShell>
      <PageHeader
        eyebrow="Admin"
        title="Bot tokens"
        description="API tokens for Posty and Daisy. A new token is shown once, then only its hash is kept."
      />

      {issued ? (
        <Card className="border-amber-500/40">
          <CardHeader>
            <CardTitle>Copy this token for {issued.bot.name}</CardTitle>
            <CardDescription>This is the only time it will be shown. Leave this screen and it is gone.</CardDescription>
          </CardHeader>
          <CardContent className="space-y-3">
            <Input readOnly value={issued.token} data-testid="input-issued-bot-token" />
            <div className="flex gap-2">
              <Button
                type="button"
                onClick={() => { void navigator.clipboard.writeText(issued.token); }}
              >
                Copy
              </Button>
              <Button type="button" variant="outline" onClick={() => setIssued(null)}>
                Done
              </Button>
            </div>
          </CardContent>
        </Card>
      ) : null}

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <KeyRound className="h-4 w-4" />
            Create token
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="flex flex-wrap gap-2">
            <Button type="button" variant="outline" onClick={() => { setName("posty"); setScopes([...PRESETS.posty]); }}>
              Posty scopes
            </Button>
            <Button type="button" variant="outline" onClick={() => { setName("daisy"); setScopes([...PRESETS.daisy]); }}>
              Daisy scopes
            </Button>
          </div>
          <Input
            value={name}
            placeholder="name, such as posty"
            onChange={(event) => setName(event.target.value)}
            data-testid="input-bot-token-name"
          />
          <div className="flex flex-wrap gap-4">
            {SCOPES.map((scope) => (
              <label key={scope} className="flex items-center gap-2 text-sm">
                <Checkbox
                  checked={scopes.includes(scope)}
                  onCheckedChange={(checked) => toggleScope(scope, checked === true)}
                />
                {scope}
              </label>
            ))}
          </div>
          <Button
            type="button"
            disabled={createToken.isPending || name.trim().length === 0 || scopes.length === 0}
            onClick={() => createToken.mutate()}
            data-testid="button-create-bot-token"
          >
            Create
          </Button>
          {error ? <p className="text-sm text-destructive">{error}</p> : null}
          {tokens.isError ? <p className="text-sm text-destructive">{(tokens.error as Error).message}</p> : null}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Issued tokens</CardTitle>
          <CardDescription>Revoke stops a token immediately. Reissue replaces it and shows the new value once.</CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          {tokens.isLoading ? <p className="text-sm text-muted-foreground">Loading tokens…</p> : null}
          {(tokens.data?.bots ?? []).length === 0 && !tokens.isLoading ? (
            <p className="text-sm text-muted-foreground">No bot tokens yet.</p>
          ) : null}
          {(tokens.data?.bots ?? []).map((bot) => (
            <div key={bot.id} className="flex flex-col gap-3 rounded-lg border p-3 sm:flex-row sm:items-center">
              <div className="min-w-0 flex-1 space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-medium">{bot.name}</span>
                  {bot.revokedAt ? <Badge variant="outline">Revoked</Badge> : <Badge variant="secondary">Active</Badge>}
                </div>
                <p className="text-sm text-muted-foreground">{bot.scopes.join(", ") || "No scopes"}</p>
                <p className="text-xs text-muted-foreground">
                  Created {formatWhen(bot.createdAt)} · Last used {formatWhen(bot.lastUsedAt)}
                  {bot.revokedAt ? ` · Revoked ${formatWhen(bot.revokedAt)}` : ""}
                </p>
              </div>
              <div className="flex gap-2">
                <Button
                  type="button"
                  variant="outline"
                  disabled={Boolean(bot.revokedAt) || revokeToken.isPending}
                  onClick={() => revokeToken.mutate(bot.id)}
                >
                  Revoke
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  disabled={reissueToken.isPending}
                  onClick={() => reissueToken.mutate(bot.id)}
                >
                  Reissue
                </Button>
              </div>
            </div>
          ))}
        </CardContent>
      </Card>
    </PageShell>
  );
}
