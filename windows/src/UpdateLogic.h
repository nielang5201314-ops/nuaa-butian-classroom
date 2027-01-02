#pragma once

#include <algorithm>
#include <cctype>
#include <limits>
#include <string>
#include <vector>

namespace ft {

struct ParsedAppVersion {
    std::vector<int> numbers;
    std::string prerelease;
};

inline std::string toLowerVersionAscii(std::string s) {
    for (char& c : s) {
        c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
    }
    return s;
}

inline ParsedAppVersion parseAppVersion(const std::string& raw) {
    ParsedAppVersion out;
    size_t start = 0;
    size_t end = raw.size();
    while (start < end && std::isspace(static_cast<unsigned char>(raw[start]))) ++start;
    while (end > start && std::isspace(static_cast<unsigned char>(raw[end - 1]))) --end;

    std::string s = raw.substr(start, end - start);
    if (!s.empty() && (s[0] == 'v' || s[0] == 'V')) {
        s.erase(0, 1);
    }

    size_t pos = 0;
    while (pos < s.size()) {
        if (!std::isdigit(static_cast<unsigned char>(s[pos]))) {
            break;
        }
        int value = 0;
        while (pos < s.size() && std::isdigit(static_cast<unsigned char>(s[pos]))) {
            int digit = s[pos] - '0';
            if (value > ((std::numeric_limits<int>::max)() - digit) / 10) {
                value = (std::numeric_limits<int>::max)();
            } else {
                value = value * 10 + digit;
            }
            ++pos;
        }
        out.numbers.push_back(value);
        if (pos < s.size() && s[pos] == '.') {
            ++pos;
            continue;
        }
        break;
    }

    if (pos < s.size()) {
        size_t preStart = pos;
        while (preStart < s.size() && (s[preStart] == '-' || s[preStart] == '.')) {
            ++preStart;
        }
        out.prerelease = toLowerVersionAscii(s.substr(preStart));
    }

    return out;
}

inline bool isNewerVersion(const std::string& candidate, const std::string& current) {
    ParsedAppVersion lhs = parseAppVersion(candidate);
    ParsedAppVersion rhs = parseAppVersion(current);
    size_t count = std::max(lhs.numbers.size(), rhs.numbers.size());
    for (size_t i = 0; i < count; ++i) {
        int a = i < lhs.numbers.size() ? lhs.numbers[i] : 0;
        int b = i < rhs.numbers.size() ? rhs.numbers[i] : 0;
        if (a != b) return a > b;
    }
    if (lhs.prerelease.empty() && !rhs.prerelease.empty()) return true;
    if (!lhs.prerelease.empty() && rhs.prerelease.empty()) return false;
    if (!lhs.prerelease.empty() && !rhs.prerelease.empty()) {
        auto splitParts = [](const std::string& v) {
            std::vector<std::string> out;
            size_t start = 0;
            while (start <= v.size()) {
                size_t dot = v.find('.', start);
                if (dot == std::string::npos) {
                    out.push_back(v.substr(start));
                    break;
                }
                out.push_back(v.substr(start, dot - start));
                start = dot + 1;
            }
            return out;
        };
        auto isDigits = [](const std::string& part) {
            return !part.empty() && std::all_of(part.begin(), part.end(), [](unsigned char c) { return std::isdigit(c) != 0; });
        };
        auto parseIntSafe = [](const std::string& part) {
            unsigned long long val = 0;
            for (char c : part) {
                unsigned long long d = static_cast<unsigned long long>(c - '0');
                if (val > ((std::numeric_limits<unsigned long long>::max)() - d) / 10ULL) {
                    return (std::numeric_limits<unsigned long long>::max)();
                }
                val = val * 10ULL + d;
            }
            return val;
        };
        const auto lp = splitParts(lhs.prerelease);
        const auto rp = splitParts(rhs.prerelease);
        const size_t n = std::max(lp.size(), rp.size());
        for (size_t i = 0; i < n; ++i) {
            if (i >= lp.size()) return false;
            if (i >= rp.size()) return true;
            if (lp[i] == rp[i]) continue;
            if (isDigits(lp[i]) && isDigits(rp[i])) {
                return parseIntSafe(lp[i]) > parseIntSafe(rp[i]);
            }
            return lp[i] > rp[i];
        }
        return false;
    }
    return false;
}

inline bool validSha256(const std::string& value) {
    if (value.size() != 64) return false;
    return std::all_of(value.begin(), value.end(), [](unsigned char c) {
        return std::isxdigit(c) != 0;
    });
}

inline std::string findSha256InSums(const std::string& sumsText, const std::string& fileName) {
    auto baseLower = [](std::string p) {
        size_t s = p.find_last_of("/\\");
        if (s != std::string::npos) p = p.substr(s + 1);
        return toLowerVersionAscii(p);
    };
    const std::string target = baseLower(fileName);
    size_t pos = 0;
    while (pos < sumsText.size()) {
        size_t eol = sumsText.find('\n', pos);
        std::string line = (eol == std::string::npos) ? sumsText.substr(pos) : sumsText.substr(pos, eol - pos);
        pos = (eol == std::string::npos) ? sumsText.size() : eol + 1;
        while (!line.empty() && (line.back() == '\r' || line.back() == ' ' || line.back() == '\t')) line.pop_back();
        size_t lead = 0;
        while (lead < line.size() && (line[lead] == ' ' || line[lead] == '\t')) ++lead;
        if (lead > 0) line.erase(0, lead);
        if (line.size() < 66) continue;
        size_t sp = line.find_first_of(" \t");
        if (sp == std::string::npos) continue;
        std::string hash = toLowerVersionAscii(line.substr(0, sp));
        if (!validSha256(hash)) continue;
        size_t nameStart = line.find_first_not_of(" \t", sp);
        if (nameStart == std::string::npos) continue;
        std::string name = line.substr(nameStart);
        if (!name.empty() && name[0] == '*') name.erase(0, 1);
        if (baseLower(name) == target) return hash;
    }
    return "";
}

} // namespace ft
