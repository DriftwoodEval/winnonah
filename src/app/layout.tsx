import "~/styles/globals.css";

import { ChangelogPopup } from "@components/layout/ChangelogPopup";
import { Header } from "@components/layout/Header";
import { StandbyBanner } from "@components/layout/StandbyBanner";
import { Toaster } from "@ui/sonner";
import type { Metadata } from "next";
import { Inter, JetBrains_Mono } from "next/font/google";
import { env } from "~/env";
import { cn } from "~/lib/utils";
import { auth } from "~/server/auth";
import Providers from "./providers";

export const metadata: Metadata = {
	title: {
		default: env.NEXT_PUBLIC_APP_TITLE,
		template: `%s | ${env.NEXT_PUBLIC_APP_TITLE}`,
	},
	description: env.NEXT_PUBLIC_APP_TITLE,
	icons: [{ rel: "icon", url: "/favicon.png" }],
};

const inter = Inter({ subsets: ["latin"], variable: "--font-sans" });

const jetBrainsMono = JetBrains_Mono({
	subsets: ["latin"],
	variable: "--font-jetbrains-mono",
	preload: false,
});

export default async function RootLayout({
	children,
}: Readonly<{ children: React.ReactNode }>) {
	const isStandby = env.SERVER_ROLE === "standby";
	// Handing the client the session up front skips its own /api/auth/session
	// round trip, so guarded pages render on first paint. With no session the
	// client still checks for itself (the UI preview fakes its session that way).
	const session = (await auth()) ?? undefined;

	return (
		<html
			className={cn("h-full", jetBrainsMono.variable, inter.variable)}
			lang="en"
			suppressHydrationWarning
		>
			<body className="flex min-h-screen flex-col bg-background">
				<Providers session={session}>
					<StandbyBanner />
					<Header />
					<main className={cn("flex grow", isStandby ? "pt-18" : "pt-10")}>
						{children}
					</main>
					<Toaster position="top-center" richColors />
					<ChangelogPopup />
				</Providers>
			</body>
		</html>
	);
}
