"use client";

import { SessionExpiryMonitor } from "@components/providers/SessionExpiryMonitor";
import { SystemUpdateMonitor } from "@components/providers/SystemUpdateMonitor";
import { ThemeProvider } from "@components/providers/ThemeProvider";
import { ImageLightboxProvider } from "@components/shared/ImageLightbox";
import { TooltipProvider } from "@ui/tooltip";
import type { Session } from "next-auth";
import { SessionProvider } from "next-auth/react";
import { RedactionProvider } from "~/app/_components/redaction/redaction";
import { TRPCReactProvider } from "~/trpc/react";

export default function Providers({
	children,
	session,
}: {
	children: React.ReactNode;
	session?: Session;
}) {
	return (
		<SessionProvider refetchOnWindowFocus={false} session={session}>
			<SessionExpiryMonitor />
			<TRPCReactProvider>
				<SystemUpdateMonitor />
				<ThemeProvider
					attribute="class"
					defaultTheme="system"
					disableTransitionOnChange
					enableSystem
				>
					<TooltipProvider>
						<ImageLightboxProvider>
							<RedactionProvider>{children}</RedactionProvider>
						</ImageLightboxProvider>
					</TooltipProvider>
				</ThemeProvider>
			</TRPCReactProvider>
		</SessionProvider>
	);
}
