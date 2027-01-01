"use client";

import { EmptyState } from "@components/shared/EmptyState";
import { useHomePages } from "~/hooks/use-home-pages";
import { HOME_WIDGET_DEFS } from "~/lib/layout/home-widgets";
import { CalendarViewWidget } from "./CalendarViewWidget";
import {
	MyInsuranceClientsWidget,
	PostVisitMessagesWidget,
	RecentClientsWidget,
} from "./ClientListWidgets";
import { ClientWidget } from "./ClientWidget";
import { DashboardSectionWidget } from "./DashboardSectionWidget";
import { MyDayWidget, WhosInWidget } from "./DayAheadWidgets";
import { GreeterScheduleWidget } from "./GreeterScheduleWidget";
import { GridWidgetCell } from "./GridWidgetCell";
import { HomeCustomizer } from "./HomeCustomizer";
import { HomePageTabs } from "./HomePageTabs";
import { IssueWidgetById } from "./IssueWidgetById";
import { ReportsSectionWidget } from "./ReportsSectionWidget";
import { RunSummaryWidget } from "./RunSummaryWidget";

export function HomePageContent() {
	const homePages = useHomePages();
	const { pages, activePage, isLoading } = homePages;

	// Don't render until we know what the user's config is, to avoid a flash of the default layout
	if (isLoading) return null;

	const hasTabs = pages.length > 1;

	return (
		<div
			className="relative flex h-full w-full flex-col overflow-hidden [--home-tabs-height:0rem] data-tabs:[--home-tabs-height:3rem] max-md:data-tabs:[--home-tabs-height:3.75rem]"
			data-tabs={hasTabs || undefined}
		>
			<div className="fixed right-4 bottom-4 z-40 shadow-md">
				<HomeCustomizer homePages={homePages} />
			</div>
			{hasTabs && (
				<div className="flex h-(--home-tabs-height) shrink-0 items-end px-4">
					<HomePageTabs homePages={homePages} />
				</div>
			)}
			<div className="min-h-0 flex-1 overflow-auto">
				{activePage.widgets.length === 0 && (
					<EmptyState
						description="Add some with the settings button in the bottom right corner."
						title="No widgets on this page"
					/>
				)}
				<div className="grid grid-cols-1 gap-4 p-4 pb-20 sm:grid-flow-dense sm:grid-cols-4">
					{activePage.widgets.map((w) => {
						const def = HOME_WIDGET_DEFS.find((d) => d.id === w.id);
						return (
							<GridWidgetCell
								autoHeight={def?.sizing === "content"}
								cols={w.cols}
								key={w.id}
								rows={w.rows}
							>
								{(() => {
									if (def?.dashboardSection) {
										return (
											<DashboardSectionWidget
												sectionTitle={def.dashboardSection}
											/>
										);
									}
									if (def?.reportSection) {
										return (
											<ReportsSectionWidget sectionId={def.reportSection} />
										);
									}
									if (w.id === "clients") return <ClientWidget />;
									if (w.id === "recent-clients") return <RecentClientsWidget />;
									if (w.id === "post-visit-messages")
										return <PostVisitMessagesWidget />;
									if (w.id === "my-insurance-clients")
										return <MyInsuranceClientsWidget />;
									if (w.id === "day-ahead-mine") return <MyDayWidget />;
									if (w.id === "day-ahead-offices") return <WhosInWidget />;
									if (w.id === "greeter-schedule")
										return <GreeterScheduleWidget />;
									if (w.id === "cal-day")
										return <CalendarViewWidget mode="day" />;
									if (w.id === "cal-3day")
										return <CalendarViewWidget mode="3day" />;
									if (w.id === "cal-week")
										return <CalendarViewWidget mode="week" />;
									if (w.id === "run-summary") return <RunSummaryWidget />;
									return <IssueWidgetById id={w.id} />;
								})()}
							</GridWidgetCell>
						);
					})}
				</div>
			</div>
		</div>
	);
}
