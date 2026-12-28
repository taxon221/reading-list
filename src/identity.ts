export function normalizeEmail(value: string | undefined | null): string {
	return (value || "").trim().toLowerCase();
}

export function defaultDisplayName(email: string): string {
	return email.split("@")[0]?.trim() || email;
}
