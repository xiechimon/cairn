CREATE TABLE `provider_credential_state` (
	`provider` text NOT NULL,
	`credentialFingerprint` text NOT NULL,
	`state` text DEFAULT 'healthy' NOT NULL,
	`resetAt` integer,
	`appealUrl` text,
	`verificationUrl` text,
	`detail` text,
	`updatedAt` integer NOT NULL,
	PRIMARY KEY(`provider`, `credentialFingerprint`)
);
