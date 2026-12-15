import React, { useState, useCallback } from "react";
import { SlideUp } from "../animations";
import { Card, CardHeader, CardBody } from "../common/Card";
import { Badge } from "../common/Badge";
import { Pagination } from "../common/Pagination";
import { AttendanceFilters } from "../common/AttendanceFilters";
import api from "../../services/api";
import { formatTime12h, calculateWorkingHours } from "../../utils/formatters";

/**
 * Self-contained admin attendance view (owns its filters, paging and fetching).
 * `onFiltersChange` lets a parent (the admin export button) see the active filters.
 */
export default function AdminAttendanceTab({
  employees = [],
  onFiltersChange,
}) {
  const [absences, setAbsences] = useState([]);
  const [loading, setLoading] = useState(false);
  const [pagination, setPagination] = useState({
    currentPage: 1,
    totalPages: 1,
    totalRecords: 0,
  });
  const [filters, setFilters] = useState({
    startDate: undefined,
    endDate: undefined,
    status: "all",
    userId: "all",
  });

  const fetchAttendance = useCallback(async (f, page = 1) => {
    setLoading(true);
    try {
      const res = await api.getAbsences(
        f.startDate,
        f.endDate,
        f.status,
        f.userId,
        page,
      );
      const { records, total } = res.data;
      setAbsences(records || []);
      setPagination({
        currentPage: page,
        totalPages: Math.ceil(total / 20),
        totalRecords: total,
      });
    } catch (err) {
      console.error("Error fetching attendance:", err);
    }
    setLoading(false);
  }, []);

  // AttendanceFilters fires onFilterChange on mount, which does the first load.
  const onFilterChange = (f) => {
    const next = {
      startDate: f.startDate,
      endDate: f.endDate,
      status: f.category,
      userId: f.userId,
    };
    setFilters(next);
    onFiltersChange?.(next);
    fetchAttendance(next, 1);
  };

  return (
    <SlideUp>
      <AttendanceFilters
        onFilterChange={onFilterChange}
        employees={employees}
      />
      <Card>
        <CardHeader>
          <h3 className="text-lg font-semibold text-neutral-900">
            Attendance Records
          </h3>
          <span className="text-sm text-neutral-500">
            Total Records: {pagination?.totalRecords || 0}
          </span>
        </CardHeader>
        <CardBody className="p-0">
          {loading ? (
            <div className="text-center py-8">Loading...</div>
          ) : (
            <>
              <div className="overflow-x-auto">
                <table className="w-full">
                  <thead className="bg-neutral-50 border-b border-neutral-200">
                    <tr>
                      <th className="px-6 py-3 text-left text-xs font-semibold text-neutral-500 uppercase">
                        Sr#
                      </th>
                      <th className="px-6 py-3 text-left text-xs font-semibold text-neutral-500 uppercase">
                        Employee
                      </th>
                      <th className="px-6 py-3 text-left text-xs font-semibold text-neutral-500 uppercase">
                        Date
                      </th>
                      <th className="px-6 py-3 text-left text-xs font-semibold text-neutral-500 uppercase">
                        Check In
                      </th>
                      <th className="px-6 py-3 text-left text-xs font-semibold text-neutral-500 uppercase">
                        Check Out
                      </th>
                      <th className="px-6 py-3 text-left text-xs font-semibold text-neutral-500 uppercase">
                        Hours
                      </th>
                      <th className="px-6 py-3 text-left text-xs font-semibold text-neutral-500 uppercase">
                        Status
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-neutral-200">
                    {absences
                      ?.filter((record) => record.status !== "weekend")
                      .map((record, idx) => (
                        <tr
                          key={idx}
                          className="hover:bg-neutral-50 transition-colors"
                        >
                          <td className="px-6 py-4 text-neutral-500">
                            {(pagination.currentPage - 1) * 20 + idx + 1}
                          </td>
                          <td className="px-6 py-4">
                            {record.user?.name || `Employee #${record.user_id}`}
                          </td>
                          <td className="px-6 py-4">
                            {new Date(record.date).toLocaleDateString()}
                          </td>
                          <td className="px-6 py-4 font-mono text-sm">
                            {formatTime12h(record.check_in_time)}
                          </td>
                          <td className="px-6 py-4 font-mono text-sm">
                            {formatTime12h(record.check_out_time)}
                          </td>
                          <td className="px-6 py-4">
                            {calculateWorkingHours(
                              record.check_in_time,
                              record.check_out_time,
                            ) || "-"}
                          </td>
                          <td className="px-6 py-4">
                            <Badge
                              variant={
                                record.status === "present"
                                  ? "success"
                                  : record.status === "absent"
                                    ? "error"
                                    : "warning"
                              }
                            >
                              {record.status}
                            </Badge>
                          </td>
                        </tr>
                      ))}
                  </tbody>
                </table>
              </div>
              <Pagination
                currentPage={pagination.currentPage}
                totalPages={pagination.totalPages}
                onPageChange={(page) => fetchAttendance(filters, page)}
              />
            </>
          )}
        </CardBody>
      </Card>
    </SlideUp>
  );
}
