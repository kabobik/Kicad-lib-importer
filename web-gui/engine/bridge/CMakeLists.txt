# KiCad Web GUI — Embind Bridge v1 CMake configuration (GPLv3+)
cmake_minimum_required(VERSION 3.21)
project(kicad_web_bridge LANGUAGES CXX)

set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)

option(KICAD_WEB_BUILD_WITH_KICAD "Link against full KiCad 10.0.8 C++ engine targets" OFF)
set(KICAD_SOURCE_DIR "" CACHE PATH "Path to KiCad 10.0.8 source tree")
set(KICAD_BUILD_DIR "" CACHE PATH "Path to KiCad 10.0.8 Emscripten build directory")

add_library(kicad_web_bridge STATIC
    kicad_web_bridge.cpp
    kicad_web_bridge.h
)

target_include_directories(kicad_web_bridge PUBLIC
    ${CMAKE_CURRENT_SOURCE_DIR}
)

if(KICAD_SOURCE_DIR)
    target_include_directories(kicad_web_bridge PRIVATE
        ${KICAD_SOURCE_DIR}/thirdparty/nlohmann_json
    )
endif()

if(KICAD_WEB_BUILD_WITH_KICAD)
    target_compile_definitions(kicad_web_bridge PRIVATE KICAD_WEB_BUILD_WITH_KICAD=1)
    target_include_directories(kicad_web_bridge PRIVATE
        ${KICAD_SOURCE_DIR}/include
        ${KICAD_SOURCE_DIR}/eeschema
        ${KICAD_SOURCE_DIR}/pcbnew
        ${KICAD_BUILD_DIR}
    )
endif()

if(EMSCRIPTEN)
    target_compile_options(kicad_web_bridge PRIVATE -pthread)
    target_link_options(kicad_web_bridge INTERFACE
        --bind
        -sJSPI=1
        -sUSE_WEBGL2=1
        -sALLOW_MEMORY_GROWTH=1
        -sINITIAL_MEMORY=268435456
        -sMAXIMUM_MEMORY=2147483648
        -sEXPORTED_RUNTIME_METHODS=["FS","ccall","cwrap"]
        -pthread
    )
endif()
