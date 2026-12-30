DROP INDEX "idx_api_keys_hash";--> statement-breakpoint
CREATE INDEX "idx_api_keys_hash" ON "api_keys" USING btree ("key_hash");--> statement-breakpoint
-- The dashboard does not store the tokens of GitHub and Google logins.
UPDATE "oauth_accounts" SET "access_token" = NULL, "refresh_token" = NULL, "expires_at" = NULL
WHERE "access_token" IS NOT NULL OR "refresh_token" IS NOT NULL OR "expires_at" IS NOT NULL;
