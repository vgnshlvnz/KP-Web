// kp-server.cpp — local HTTP service around libkpreports for the KP Web
// prototype. Serves the web/ folder and four JSON endpoints:
//
//   POST /api/chart    birth data + ayanamsa + house system -> the full
//                      livedata::build() record sets and vars (same JSON
//                      shape as export_natal.cpp), plus the four chart
//                      angles and the birth-day panchang row (yoga/karana).
//   POST /api/preview  the desktop BirthEntryCalculator equivalent: one
//                      computeChart() -> 9 planets + 12 cusps + angles.
//   POST /api/rp       livedata::rulingPlanets() at one instant (same JSON
//                      shape as export_rp.cpp).
//   GET  /api/places   q= -> cities table of locations.db (GeoNames).
//
// Read-only against the ephemeris directory and locations.db. One engine,
// every engine call under one mutex (Swiss Ephemeris is process-global).
// Build: see build.sh. Run: kp-server [port] [ephPath] [webDir] [dataDir].

#include <QCoreApplication>
#include <QJsonArray>
#include <QJsonDocument>
#include <QJsonObject>
#include <QDate>
#include <QTime>
#include <QUrl>
#include <QSqlDatabase>
#include <QSqlQuery>
#include <QSqlError>
#include <QThread>

#include <arpa/inet.h>
#include <netinet/in.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <unistd.h>

#include <atomic>
#include <cstring>
#include <filesystem>
#include <fstream>
#include <mutex>
#include <sstream>
#include <string>
#include <thread>
#include <vector>

#include "EphemerisEngine.h"
#include "livedata.h"
#include "kpconst.h"
#include "kpAyanamsa.h"
#include "livechart.h"
#include "reportdata.h"
#include "smalldialogs.h" // kHouseSystems (name -> Swiss Ephemeris letter)

namespace {

std::mutex g_engMutex;          // one thread may touch the engine at a time
EphemerisEngine *g_engine = nullptr;
QString g_ephPath;
QString g_webDir;
QString g_dataDir;
std::atomic<bool> g_stop{false};

const char *mimeFor(const std::string &path)
{
    auto ends = [&](const char *s) {
        size_t n = strlen(s);
        return path.size() >= n && path.compare(path.size() - n, n, s) == 0;
    };
    if (ends(".html")) return "text/html; charset=utf-8";
    if (ends(".css")) return "text/css; charset=utf-8";
    if (ends(".js")) return "text/javascript; charset=utf-8";
    if (ends(".json")) return "application/json";
    if (ends(".png")) return "image/png";
    if (ends(".svg")) return "image/svg+xml";
    if (ends(".ico")) return "image/x-icon";
    if (ends(".woff2")) return "font/woff2";
    if (ends(".txt")) return "text/plain; charset=utf-8";
    return "application/octet-stream";
}

/* ------------------------------------------------------------------ http */

struct Request {
    std::string method, target, query;
    std::string body;
};

bool readLine(int fd, std::string &out)
{
    out.clear();
    char c;
    while (read(fd, &c, 1) == 1) {
        if (c == '\n') return !out.empty() || true;
        out.push_back(c);
        if (out.size() > 65536) return false;
    }
    return false;
}

bool readRequest(int fd, Request &req)
{
    std::string line;
    if (!readLine(fd, line)) return false;
    {
        std::istringstream ls(line);
        std::string version;
        if (!(ls >> req.method >> req.target >> version)) return false;
    }
    size_t contentLength = 0;
    bool haveEncoding = false;
    for (;;) {
        if (!readLine(fd, line)) return false;
        if (line == "\r" || line.empty()) break;
        std::string lower = line;
        for (auto &c : lower) c = tolower((unsigned char)c);
        if (lower.rfind("content-length:", 0) == 0)
            contentLength = strtoul(line.c_str() + 15, nullptr, 10);
        if (lower.rfind("transfer-encoding:", 0) == 0) haveEncoding = true;
        if (line.size() > 65536) return false;
    }
    if (haveEncoding) return false; // chunked bodies are not used
    req.body.resize(contentLength);
    size_t got = 0;
    while (got < contentLength) {
        ssize_t n = read(fd, req.body.data() + got, contentLength - got);
        if (n <= 0) return false;
        got += size_t(n);
    }
    size_t q = req.target.find('?');
    if (q != std::string::npos) {
        req.query = req.target.substr(q + 1);
        req.target = req.target.substr(0, q);
    }
    return true;
}

std::string urlDecode(const std::string &in)
{
    std::string out;
    for (size_t i = 0; i < in.size(); ++i) {
        if (in[i] == '+' ) out.push_back(' ');
        else if (in[i] == '%' && i + 2 < in.size()) {
            int hi = isdigit((unsigned char)in[i + 1]) ? in[i + 1] - '0'
                 : toupper((unsigned char)in[i + 1]) - 'A' + 10;
            int lo = isdigit((unsigned char)in[i + 2]) ? in[i + 2] - '0'
                 : toupper((unsigned char)in[i + 2]) - 'A' + 10;
            out.push_back(char((hi << 4) | lo));
            i += 2;
        } else out.push_back(in[i]);
    }
    return out;
}

QJsonObject queryObject(const std::string &query)
{
    QJsonObject o;
    size_t i = 0;
    while (i < query.size()) {
        size_t amp = query.find('&', i);
        if (amp == std::string::npos) amp = query.size();
        std::string pair = query.substr(i, amp - i);
        size_t eq = pair.find('=');
        if (eq != std::string::npos)
            o.insert(QString::fromStdString(urlDecode(pair.substr(0, eq))),
                     QString::fromStdString(urlDecode(pair.substr(eq + 1))));
        i = amp + 1;
    }
    return o;
}

void sendResponse(int fd, int status, const char *statusText,
                  const std::string &contentType, const std::string &body)
{
    std::ostringstream head;
    head << "HTTP/1.1 " << status << " " << statusText << "\r\n"
         << "Content-Type: " << contentType << "\r\n"
         << "Content-Length: " << body.size() << "\r\n"
         << "Cache-Control: no-store\r\n"
         << "Connection: close\r\n\r\n";
    std::string out = head.str();
    out += body;
    size_t sent = 0;
    while (sent < out.size()) {
        ssize_t n = write(fd, out.data() + sent, out.size() - sent);
        if (n <= 0) return;
        sent += size_t(n);
    }
}

void sendJson(int fd, int status, const QJsonObject &o)
{
    sendResponse(fd, status, status == 200 ? "OK" : "Error",
                 "application/json",
                 QJsonDocument(o).toJson(QJsonDocument::Compact).constData());
}

void sendError(int fd, int status, const QString &message)
{
    QJsonObject o;
    o.insert("error", message);
    sendJson(fd, status, o);
}

void serveStatic(int fd, const std::string &target)
{
    std::string rel = target == "/" ? "/index.html" : target;
    std::filesystem::path root = std::filesystem::canonical(g_webDir.toStdString());
    std::filesystem::path file = root / rel.substr(1);
    std::error_code ec;
    file = std::filesystem::weakly_canonical(file, ec);
    if (ec || !file.string().starts_with(root.string())
        || !std::filesystem::is_regular_file(file, ec)) {
        sendResponse(fd, 404, "Not Found", "text/plain; charset=utf-8", "not found");
        return;
    }
    std::ifstream in(file, std::ios::binary);
    std::ostringstream body;
    body << in.rdbuf();
    sendResponse(fd, 200, "OK", mimeFor(file.string()), body.str());
}

/* ------------------------------------------------------------- endpoints */

QJsonObject recordSetsToJson(const ReportData &data)
{
    QJsonObject root, vo, so;
    for (auto it = data.vars.constBegin(); it != data.vars.constEnd(); ++it)
        vo.insert(it.key(), it.value());
    root.insert("vars", vo);
    for (const RecordSet &rs : data.sets) {
        QJsonObject one;
        QJsonArray fa, ra;
        for (const QString &f : rs.fields) fa.append(f);
        for (const QStringList &row : rs.rows) {
            QJsonArray line;
            for (const QString &c : row) line.append(c);
            ra.append(line);
        }
        one.insert("fields", fa);
        one.insert("rows", ra);
        so.insert(rs.prefix, one);
    }
    root.insert("sets", so);
    return root;
}

char houseKey(const QString &name, bool *ok)
{
    *ok = false;
    for (const HouseSystemItem &h : kHouseSystems)
        if (name == QString::fromLatin1(h.name)) { *ok = true; return h.key; }
    return 'P';
}

double parseHour(const QTime &t)
{
    return t.hour() + t.minute() / 60.0 + t.second() / 3600.0;
}

/* Shared input validation for /api/chart and /api/preview. Returns false
 * and fills *err on a bad request. */
bool fillChartInput(const QJsonObject &o, ChartInput *in, int *sidMode,
                    char *hsys, QString *err)
{
    const QString ayName = o.value("ayanamsa").toString("Lahiri");
    const int mode = kp::sidModeForAyanamsaName(ayName);
    if (mode == -1 || !EphemerisEngine::sidModeAccepted(mode)) {
        *err = kp::ayanamsaUnavailableReason(ayName);
        return false;
    }
    bool hok = false;
    const char key = houseKey(o.value("hsys").toString("Placidus"), &hok);
    if (!hok) { *err = QStringLiteral("unknown house system"); return false; }

    const QDate d = QDate::fromString(o.value("date").toString(), Qt::ISODate);
    QString ts = o.value("time").toString("00:00:00");
    QTime t = QTime::fromString(ts, "HH:mm:ss");
    if (!t.isValid()) t = QTime::fromString(ts, "HH:mm");
    if (!d.isValid() || !t.isValid()) { *err = "bad date or time"; return false; }

    in->firstName = o.value("firstName").toString();
    in->lastName = o.value("lastName").toString();
    in->name = o.value("name").toString();
    if (in->name.isEmpty()) in->name = (in->firstName + " " + in->lastName).trimmed();
    if (in->name.isEmpty()) in->name = QStringLiteral("Unnamed");
    in->by = d.year(); in->bm = d.month(); in->bd = d.day();
    in->bH = t.hour(); in->bM = t.minute(); in->bS = t.second();
    in->lat = o.value("lat").toDouble(3.1667);
    in->lon = o.value("lon").toDouble(101.7);
    in->altMeters = o.value("alt").toDouble(0.0);
    in->tzHours = o.value("tz").toDouble(8.0);
    in->city = o.value("city").toString();
    in->state = o.value("state").toString();
    in->country = o.value("country").toString();
    {
        const int tzMin = int(std::lround(in->tzHours * 60.0));
        const int absMin = std::abs(tzMin);
        in->timeZoneName = QStringLiteral("GMT %1%2:%3")
                               .arg(tzMin < 0 ? QChar('-') : QChar('+'))
                               .arg(absMin / 60)
                               .arg(absMin % 60, 2, 10, QChar('0'));
    }
    in->ayanamsaId = kp::ayanamsaIdForName(ayName);
    in->sidMode = mode;
    in->hsys = key;
    /* natal chart: casting time == birth time (MainWindow::buildChartInput) */
    in->cy = in->by; in->cm = in->bm; in->cd = in->bd;
    in->cH = in->bH; in->cM = in->bM; in->cS = in->bS;
    in->castLat = in->lat; in->castLon = in->lon;
    in->castPlace = in->city.isEmpty() ? in->country
                                       : in->city + (in->country.isEmpty()
                                                         ? QString()
                                                         : ", " + in->country);
    const QDate dd(in->by, in->bm, in->bd);
    in->startDate = dd.addDays(-28);
    in->endDate = dd.addDays(28);
    in->selectedYear = dd.year();
    *sidMode = mode;
    *hsys = key;
    return true;
}

double norm360(double d)
{
    double x = std::fmod(d, 360.0);
    return x < 0 ? x + 360.0 : x;
}

QJsonObject anglesToJson(const Chart &ch)
{
    /* cusps, Asc, MC and Vertex are shown sidereal (tropical - sidOffset),
     * as MainWindow does (mainwindow.cpp "shown sidereal" comment). */
    const double off = ch.sidOffset;
    QJsonObject o;
    auto one = [&](const char *key, double trop) {
        double sid = norm360(trop - off);
        QJsonObject a;
        a.insert("deg", sid);
        a.insert("text", QString::fromStdString(EphemerisEngine::formatSign(sid)));
        o.insert(key, a);
    };
    one("asc", ch.asc);
    one("mc", ch.mc);
    /* ARMC is a right ascension, not a zodiac longitude: shown as is
     * (mainwindow.cpp house table). */
    o.insert("armc", QJsonObject{{"deg", norm360(ch.armc)},
                                 {"text", QString::fromStdString(
                                     EphemerisEngine::formatSign(ch.armc))}});
    one("vertex", ch.vertex);
    return o;
}

QJsonObject panchangDayToJson(const livedata::PanchangDay &day)
{
    auto items = [](const std::vector<livedata::PanchangItem> &v) {
        QJsonArray a;
        for (const livedata::PanchangItem &it : v) {
            QJsonObject o;
            o.insert("label", it.label);
            o.insert("when", it.when);
            o.insert("index", it.index);
            a.append(o);
        }
        return a;
    };
    QJsonObject o;
    o.insert("weekday", day.weekday);
    o.insert("rise", day.rise);
    o.insert("set", day.set);
    o.insert("nakshatra", items(day.nakshatra));
    o.insert("tithi", items(day.tithi));
    o.insert("yoga", items(day.yoga));
    o.insert("karana", items(day.karana));
    return o;
}

void handleChart(int fd, const std::string &body)
{
    const QJsonObject o = QJsonDocument::fromJson(
        QByteArray::fromStdString(body)).object();
    ChartInput in;
    int sidMode = 1;
    char hsys = 'P';
    QString err;
    if (!fillChartInput(o, &in, &sidMode, &hsys, &err)) {
        sendError(fd, 400, err);
        return;
    }
    std::lock_guard<std::mutex> lock(g_engMutex);
    ReportData data = livedata::build(in, EngConfig{}, g_ephPath, &err);
    if (data.sets.isEmpty()) {
        sendError(fd, 500, err.isEmpty() ? QStringLiteral("build failed") : err);
        return;
    }
    QJsonObject root = recordSetsToJson(data);

    /* the four angles from the engine's own chart computation */
    EphemerisEngine e;
    if (e.init(g_ephPath.toStdString())) {
        if (kp::isKpSidMode(sidMode))
            e.setKpDate(in.by, in.bm, in.bd, in.bH, in.bM, in.bS);
        const double jdUt = e.julday(in.by, in.bm, in.bd,
                                     parseHour(QTime(in.bH, in.bM, in.bS)),
                                     false) - in.tzHours / 24.0;
        const Chart ch = e.computeChart(jdUt, in.lat, in.lon, hsys, sidMode);
        if (ch.ok) {
            root.insert("angles", anglesToJson(ch));
            root.insert("ayanamsaDeg", ch.ayanamsa); /* mean, full precision */
        }
        e.shutdown();
    }

    /* birth-day panchang row: yoga + karana are not in the record sets */
    livedata::PanchangTable table = livedata::panchangTable(*g_engine, sidMode,
                                                  in.by, in.bm, in.bd,
                                                  in.by, in.bm, in.bd,
                                                  in.tzHours, in.lat, in.lon);
    if (table.ok && !table.days.empty())
        root.insert("birthPanchang", panchangDayToJson(table.days.front()));
    sendJson(fd, 200, root);
}

void handlePreview(int fd, const std::string &body)
{
    const QJsonObject o = QJsonDocument::fromJson(
        QByteArray::fromStdString(body)).object();
    ChartInput in;
    int sidMode = 1;
    char hsys = 'P';
    QString err;
    if (!fillChartInput(o, &in, &sidMode, &hsys, &err)) {
        sendError(fd, 400, err);
        return;
    }
    std::lock_guard<std::mutex> lock(g_engMutex);
    if (kp::isKpSidMode(sidMode))
        g_engine->setKpDate(in.by, in.bm, in.bd, in.bH, in.bM, in.bS);
    const double jdUt = g_engine->julday(in.by, in.bm, in.bd,
                                         parseHour(QTime(in.bH, in.bM, in.bS)),
                                         false) - in.tzHours / 24.0;
    const Chart ch = g_engine->computeChart(jdUt, in.lat, in.lon, hsys, sidMode);
    if (!ch.ok) {
        sendError(fd, 500, QString::fromStdString(ch.error));
        return;
    }
    QJsonObject root;
    root.insert("angles", anglesToJson(ch));
    QJsonArray cusps;
    for (int i = 1; i <= 12; ++i) cusps.append(norm360(ch.cusps[i] - ch.sidOffset));
    root.insert("cusps", cusps);
    /* the nine classical planets + nodes, product order (the desktop
     * BirthEntry live table shows Sun..Saturn + Rahu/Ketu) */
    QJsonArray planets;
    for (size_t i = 0; i < ch.planetsSidereal.size() && i < 11; ++i) {
        const BodyPosition &p = ch.planetsSidereal[i];
        if (std::string(p.name) == "Uranus" || std::string(p.name) == "Neptune"
            || std::string(p.name) == "Pluto")
            continue;
        QJsonObject one;
        one.insert("name", QString::fromStdString(p.name));
        one.insert("lon", p.lon);
        one.insert("speed", p.speed);
        const kp::LordPath lp = kp::lordPath(p.lon);
        QJsonArray lords;
        for (int k = 0; k < 4; ++k)
            lords.append(QString::fromUtf8(kp::kPlanetNames[lp.lord[k]]));
        one.insert("star", lp.star);
        one.insert("lords", lords);
        planets.append(one);
    }
    root.insert("planets", planets);
    sendJson(fd, 200, root);
}

void handleRp(int fd, const std::string &body)
{
    const QJsonObject o = QJsonDocument::fromJson(
        QByteArray::fromStdString(body)).object();
    const QString ayName = o.value("ayanamsa").toString("Lahiri");
    const int mode = kp::sidModeForAyanamsaName(ayName);
    if (mode == -1 || !EphemerisEngine::sidModeAccepted(mode)) {
        sendError(fd, 400, kp::ayanamsaUnavailableReason(ayName));
        return;
    }
    bool hok = false;
    const char hsys = houseKey(o.value("hsys").toString("Placidus"), &hok);
    if (!hok) { sendError(fd, 400, "unknown house system"); return; }
    const int y = o.value("y").toInt(1985);
    const int m = o.value("m").toInt(3);
    const int d = o.value("d").toInt(15);
    const double hour = o.value("hour").toDouble(6.5);
    const double tz = o.value("tz").toDouble(8.0);
    const double lat = o.value("lat").toDouble(3.1667);
    const double lon = o.value("lon").toDouble(101.7);
    std::lock_guard<std::mutex> lock(g_engMutex);
    const double jdUt = g_engine->julday(y, m, d, hour, false) - tz / 24.0;
    const livedata::RulingPlanets r =
        livedata::rulingPlanets(*g_engine, mode, jdUt, lat, lon, hsys, tz, true);
    if (!r.ok) { sendError(fd, 500, r.error); return; }
    QJsonObject out;
    QJsonArray rowsA;
    for (int i = 0; i < 5; ++i) {
        QJsonArray row;
        row.append(r.lon[i]);
        for (int k = 0; k < 4; ++k)
            row.append(QString::fromUtf8(kp::kPlanetNames[r.lord[i][k]]));
        rowsA.append(row);
    }
    out.insert("rows", rowsA);
    out.insert("ssslMoon", r.ssslMoon >= 0
                   ? QString::fromUtf8(kp::kPlanetNames[r.ssslMoon])
                   : QString());
    out.insert("dayLord", QString::fromUtf8(kp::kPlanetNames[r.dayLord]));
    out.insert("vedicDay", r.vedicDay);
    out.insert("moonStar", r.moonStar);
    out.insert("unique", QJsonArray::fromStringList(r.unique));
    out.insert("nodeAgents", QJsonArray::fromStringList(r.nodeAgents));
    sendJson(fd, 200, out);
}

void handlePlaces(int fd, const QJsonObject &query)
{
    const QString q = query.value("q").toString().trimmed();
    QJsonArray out;
    if (q.size() < 2) { sendJson(fd, 200, QJsonObject{{"rows", out}}); return; }
    const QString connName = QStringLiteral("places-%1")
        .arg(uint(QDateTime::currentMSecsSinceEpoch()));
    QSqlDatabase db = QSqlDatabase::addDatabase("QSQLITE", connName);
    db.setDatabaseName(g_dataDir + "/locations.db");
    if (!db.open()) {
        sendError(fd, 500, db.lastError().text());
        return;
    }
    QSqlQuery sq(db);
    sq.prepare("SELECT country, name, latitude, longitude FROM cities "
               "WHERE name LIKE :q ESCAPE '\\' ORDER BY name LIMIT 25");
    QString like = q;
    like.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_");
    sq.bindValue(":q", "%" + like + "%");
    if (!sq.exec()) {
        sendError(fd, 500, sq.lastError().text());
    } else {
        while (sq.next()) {
            QJsonObject row;
            row.insert("country", sq.value(0).toString());
            row.insert("name", sq.value(1).toString());
            row.insert("lat", sq.value(2).toDouble());
            row.insert("lon", sq.value(3).toDouble());
            out.append(row);
        }
        QJsonObject o;
        o.insert("rows", out);
        sendJson(fd, 200, o);
    }
    db.close();
    QSqlDatabase::removeDatabase(db.connectionName());
}

void handleConnection(int fd, const Request &req)
{
    if (req.method == "GET" && (req.target == "/" || req.target.starts_with("/"))) {
        if (req.target == "/api/health") {
            sendJson(fd, 200, QJsonObject{{"ok", true}});
        } else if (req.target == "/api/places") {
            handlePlaces(fd, queryObject(req.query));
        } else if (req.target.starts_with("/api/")) {
            sendError(fd, 404, "no such endpoint");
        } else {
            serveStatic(fd, req.target);
        }
        return;
    }
    if (req.method == "POST") {
        if (req.target == "/api/chart") { handleChart(fd, req.body); return; }
        if (req.target == "/api/preview") { handlePreview(fd, req.body); return; }
        if (req.target == "/api/rp") { handleRp(fd, req.body); return; }
    }
    sendResponse(fd, 404, "Not Found", "text/plain; charset=utf-8", "not found");
}

void clientThread(int fd)
{
    Request req;
    if (readRequest(fd, req)) handleConnection(fd, req);
    close(fd);
}

} // namespace

int main(int argc, char **argv)
{
    QCoreApplication app(argc, argv);
    const int port = argc > 1 ? atoi(argv[1]) : 8791;
    g_ephPath = argc > 2 ? QString::fromLocal8Bit(argv[2])
                         : QStringLiteral("/home/y2kpoochi/KP-Qt-latest/build/EPH");
    g_webDir = argc > 3 ? QString::fromLocal8Bit(argv[3])
                        : QString::fromLocal8Bit(argv[0]).section("/", 0, -2)
                              + "/../web";
    g_dataDir = argc > 4 ? QString::fromLocal8Bit(argv[4])
                         : QStringLiteral("../../../src-kpqt/repo/data");

    EphemerisEngine engine;
    if (!engine.init(g_ephPath.toStdString())) {
        fprintf(stderr, "kp-server: ephemeris init failed at %s\n",
                g_ephPath.toLocal8Bit().constData());
        return 1;
    }
    g_engine = &engine;

    int listenFd = socket(AF_INET, SOCK_STREAM, 0);
    int one = 1;
    setsockopt(listenFd, SOL_SOCKET, SO_REUSEADDR, &one, sizeof(one));
    sockaddr_in addr{};
    addr.sin_family = AF_INET;
    addr.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    addr.sin_port = htons((unsigned short)port);
    if (bind(listenFd, (sockaddr *)&addr, sizeof(addr)) != 0 ||
        listen(listenFd, 16) != 0) {
        perror("kp-server: bind");
        return 1;
    }
    printf("kp-server listening on http://127.0.0.1:%d\n"
           "  web:  %s\n  eph:  %s\n  data: %s\n",
           port, g_webDir.toLocal8Bit().constData(),
           g_ephPath.toLocal8Bit().constData(),
           g_dataDir.toLocal8Bit().constData());
    fflush(stdout);
    while (!g_stop.load()) {
        int fd = accept(listenFd, nullptr, nullptr);
        if (fd < 0) continue;
        std::thread(clientThread, fd).detach();
    }
    engine.shutdown();
    close(listenFd);
    return 0;
}